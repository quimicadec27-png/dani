/**
 * QUÍMICA DEC — Backend API del CRM B2B y Cerebro IA de "Dani"
 * ==========================================================
 * Servidor Express con Reglas Comerciales Exactas, Precios Corregidos desde WooCommerce,
 * Cotización por Presentaciones Reales, Edición de Leads (Nombre, Tel, DNI), Auto-polling y Sync CRM.
 */

require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const fs = require('fs');
const https = require('https');
const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');
const Groq = require('groq-sdk');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'qdec_jwt_sec_2026_concepcion_er';
const USERS_FILE = path.join(__dirname, 'data', 'crm_users.json');

function getCrmUsers() {
    try {
        if (!fs.existsSync(USERS_FILE)) return [];
        return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    } catch (e) {
        console.error('[CRM Auth] Error leyendo usuarios:', e.message);
        return [];
    }
}

function saveCrmUsers(users) {
    try {
        const dir = path.dirname(USERS_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
        return true;
    } catch (e) {
        console.error('[CRM Auth] Error guardando usuarios:', e.message);
        return false;
    }
}

// Configuración de Seguridad y Middleware (Restringir CORS a dominios oficiales de Química DEC y Render)
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

const allowedOrigins = [
    'https://quimicadec.com',
    'https://www.quimicadec.com',
    'https://nueva.quimicadec.com',
    'https://crm.quimicadec.com',
    'https://dani-bxav.onrender.com',
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:5173'
];

app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin) || origin.endsWith('.quimicadec.com')) {
            return callback(null, true);
        }
        return callback(new Error('Bloqueado por política CORS de Química DEC'));
    },
    credentials: true
}));

app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && (allowedOrigins.includes(origin) || origin.endsWith('.quimicadec.com'))) {
        res.header('Access-Control-Allow-Origin', origin);
        res.header('Access-Control-Allow-Credentials', 'true');
    }
    res.header('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
});

// Middleware de Autenticación Robusta para Endpoints Administrativos y PII del CRM
const requireCrmAuth = (req, res, next) => {
    if (req.method === 'OPTIONS') return next();

    const authHeader = req.headers['authorization'] || req.headers['x-crm-token'] || req.query.crm_token;
    if (!authHeader) {
        return res.status(401).json({ success: false, error: 'Acceso no autorizado al CRM. Inicie sesión.' });
    }

    const token = typeof authHeader === 'string' ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
    const validMasterTokens = [process.env.CRM_ADMIN_SECRET].filter(Boolean);

    // 1. Clave maestra interna (para scripts de sincronización o automatizaciones autorizadas)
    if (validMasterTokens.includes(token)) {
        req.crmUser = { id: 'admin_master', name: 'Administrador General', role: 'director' };
        return next();
    }

    // 2. Token de sesión JWT firmado
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.crmUser = decoded;
        return next();
    } catch (err) {
        return res.status(401).json({ success: false, error: 'Sesión expirada o token inválido. Por favor vuelva a iniciar sesión.' });
    }
};

// Middlewares de Autorización por Rol y Permisos (RBAC / Anti-BFLA)
const requireDirector = (req, res, next) => {
    if (req.crmUser && (req.crmUser.role === 'director' || req.crmUser.role === 'admin')) {
        return next();
    }
    return res.status(403).json({ success: false, error: 'Acceso denegado: se requieren permisos de Dirección.' });
};

const requirePermission = (permField) => (req, res, next) => {
    if (req.crmUser && (req.crmUser.role === 'director' || req.crmUser.role === 'admin' || req.crmUser[permField] === 1)) {
        return next();
    }
    return res.status(403).json({ success: false, error: 'Acceso denegado: tu cuenta no tiene permiso para esta acción.' });
};

function sanitizePostgrestVal(v) {
    return String(v || '').replace(/[,().*%\\'"`]/g, '').trim();
}

function stripHtmlTags(v) {
    return String(v || '').replace(/[<>]/g, '').trim();
}

function revalidateWebCache() {
    const secret = process.env.DEPLOY_WEBHOOK_SECRET || 'quimica_dec_deploy_secret_2026';
    fetch('https://quimicadec.com/api/revalidate', {
        method: 'POST',
        headers: { 'x-revalidate-secret': secret }
    }).catch(() => {});
}
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
}));

app.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'icon-192.png'));
});

// =========================================================================
// RUTAS DE AUTENTICACIÓN CRM (JWT + BCRYPT)
// =========================================================================

// Rate limiter simple en memoria para login (anti fuerza bruta)
const loginAttemptsByIp = new Map();

// POST /api/crm/auth/login
app.post('/api/crm/auth/login', (req, res) => {
    try {
        const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
        const now = Date.now();
        const attemptInfo = loginAttemptsByIp.get(clientIp);
        if (attemptInfo && now < attemptInfo.resetAt && attemptInfo.count >= 12) {
            return res.status(429).json({ success: false, error: 'Demasiados intentos fallidos. Esperá unos minutos e intentá nuevamente.' });
        }

        const { email, password } = req.body || {};
        if (!email || !password) {
            return res.status(400).json({ success: false, error: 'Debe ingresar correo y contraseña' });
        }

        const cleanEmail = String(email).trim().toLowerCase();
        const cleanPass = String(password).trim();
        const users = getCrmUsers();
        const user = users.find(u => u.email.toLowerCase() === cleanEmail);

        if (!user) {
            return res.status(401).json({ success: false, error: 'Credenciales inválidas. Verificá tu correo y contraseña.' });
        }

        let match = false;
        try {
            match = bcrypt.compareSync(cleanPass, user.password_hash);
        } catch (e) {}

        if (!match) {
            const prev = loginAttemptsByIp.get(clientIp);
            if (!prev || now >= prev.resetAt) {
                loginAttemptsByIp.set(clientIp, { count: 1, resetAt: now + 15 * 60 * 1000 });
            } else {
                prev.count++;
            }
            return res.status(401).json({ success: false, error: 'Credenciales inválidas. Verificá tu correo y contraseña.' });
        }

        loginAttemptsByIp.delete(clientIp);

        const userPayload = {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            can_edit_prices: user.can_edit_prices,
            can_edit_content: user.can_edit_content,
            can_view_audit: user.can_view_audit,
            can_export_clients: user.can_export_clients
        };

        // Token firmado con validez de 30 días para no incomodar al personal
        const token = jwt.sign(userPayload, JWT_SECRET, { expiresIn: '30d' });

        return res.json({
            success: true,
            token,
            user: userPayload
        });
    } catch (e) {
        console.error('[CRM Auth Login Error]:', e);
        return res.status(500).json({ success: false, error: 'Error del servidor al autenticar' });
    }
});

// GET /api/crm/auth/verify
app.get('/api/crm/auth/verify', (req, res) => {
    const authHeader = req.headers['authorization'] || req.headers['x-crm-token'];
    if (!authHeader) {
        return res.status(401).json({ success: false, error: 'Token no provisto' });
    }
    const token = typeof authHeader === 'string' ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
    const validMasterTokens = [process.env.CRM_ADMIN_SECRET].filter(Boolean);

    if (validMasterTokens.includes(token)) {
        return res.json({
            success: true,
            user: { id: 'admin_master', name: 'Administrador General', role: 'director' }
        });
    }

    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        return res.json({ success: true, user: decoded });
    } catch (e) {
        return res.status(401).json({ success: false, error: 'Sesión expirada o token inválido' });
    }
});

// GET /api/crm/seguridad/metricas-cloudflare
app.get('/api/crm/seguridad/metricas-cloudflare', requireCrmAuth, requirePermission('can_view_audit'), async (req, res) => {
    try {
        const token = process.env.CLOUDFLARE_API_TOKEN;
        const zoneId = process.env.CLOUDFLARE_ZONE_ID;
        if (!token || !zoneId) {
            return res.status(400).json({ success: false, error: 'Cloudflare no configurado en variables de entorno' });
        }

        const query = {
            query: `query {
              viewer {
                zones(filter: {zoneTag: "${zoneId}"}) {
                  httpRequests1dGroups(limit: 7, filter: {date_gt: "2026-10-01"}) {
                    dimensions { date }
                    sum { requests bytes threats cachedRequests cachedBytes }
                  }
                }
              }
            }`
        };

        const cfRes = await axios.post('https://api.cloudflare.com/client/v4/graphql', query, {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            timeout: 8000
        });

        const groups = cfRes.data?.data?.viewer?.zones?.[0]?.httpRequests1dGroups || [];
        return res.json({
            success: true,
            zone: 'quimicadec.com',
            zoneId,
            history: groups
        });
    } catch (e) {
        console.error('[Cloudflare Metrics Error]:', e.response?.data || e.message);
        return res.status(500).json({ success: false, error: e.message });
    }
});

// Inicialización de Clientes (prioriza SUPABASE_SERVICE_ROLE_KEY para compatibilidad con RLS estricto)
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY,
    { auth: { persistSession: false } }
);
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const ALLOWED_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif']);
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024; // 8 MB

function hasValidImageMagicBytes(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    // GIF: 47 49 46 38
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
    // WEBP: RIFF....WEBP
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;
    // AVIF / HEIF: ....ftyp
    if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
    return false;
}

// Función centralizada para guardar imágenes en almacenamiento local y público
function saveBase64Image(base64Str, originalFilename, prefix = 'upload') {
    const uploadsDir = path.join(__dirname, 'public', 'uploads');
    if (!fs.existsSync(uploadsDir)) {
        fs.mkdirSync(uploadsDir, { recursive: true });
    }

    let ext = 'jpg';
    let dataBuffer;
    if (typeof base64Str === 'string' && base64Str.includes(';base64,')) {
        const parts = base64Str.split(';base64,');
        const mime = (parts[0].split(':')[1] || '').toLowerCase().trim();
        if (mime) {
            const rawExt = (mime.split('/')[1] || '').toLowerCase().trim();
            const normalizedExt = rawExt === 'jpeg' ? 'jpg' : rawExt;
            if (!ALLOWED_IMAGE_EXTS.has(normalizedExt)) {
                throw new Error('Tipo de imagen no permitido. Solo se aceptan JPG, PNG, WEBP, AVIF o GIF.');
            }
            ext = normalizedExt;
        }
        dataBuffer = Buffer.from(parts[1], 'base64');
    } else if (typeof base64Str === 'string') {
        dataBuffer = Buffer.from(base64Str, 'base64');
    } else if (Buffer.isBuffer(base64Str)) {
        dataBuffer = base64Str;
    } else {
        throw new Error('Formato de imagen inválido');
    }

    if (dataBuffer.length === 0 || dataBuffer.length > MAX_UPLOAD_BYTES) {
        throw new Error('El archivo excede el tamaño máximo permitido (8 MB).');
    }

    if (!hasValidImageMagicBytes(dataBuffer)) {
        throw new Error('El contenido del archivo no corresponde a una imagen válida.');
    }

    if (originalFilename && originalFilename.includes('.')) {
        const fileExt = originalFilename.split('.').pop().toLowerCase();
        if (ALLOWED_IMAGE_EXTS.has(fileExt)) {
            ext = fileExt === 'jpeg' ? 'jpg' : fileExt;
        }
    }

    const cleanBase = (originalFilename ? originalFilename.replace(/\.[^/.]+$/, "") : prefix + '_' + Date.now())
        .replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = cleanBase + '.' + ext;

    const crmFilePath = path.join(uploadsDir, filename);
    fs.writeFileSync(crmFilePath, dataBuffer);

    // Guardar copia en quimica_dec_web/public/productos si existe
    const webPublicDir = path.join(__dirname, '..', 'quimica_dec_web', 'public', 'productos');
    if (fs.existsSync(webPublicDir)) {
        try {
            fs.writeFileSync(path.join(webPublicDir, filename), dataBuffer);
        } catch (e) {}
    }

    return {
        filename,
        publicUrl: '/uploads/' + filename,
        dataBuffer,
        ext
    };
}



// ===== MEDIA PERSISTENTE: el disco de Render se borra en cada deploy, por eso las imágenes
// subidas desde el CRM se envían al VPS de Hostinger (cacheadas por Cloudflare Edge)
// y solo caen a Supabase como respaldo de emergencia si el VPS no responde.
const MEDIA_BASE_URL = process.env.CRM_PUBLIC_URL || 'https://crm.quimicadec.com';
const VPS_MEDIA_UPLOAD_URL = process.env.VPS_MEDIA_UPLOAD_URL || 'https://quimicadec.com/api/media/upload';
const MIME_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };

async function persistMedia(saved) {
    const mediaSecret = process.env.MEDIA_UPLOAD_SECRET || process.env.DEPLOY_WEBHOOK_SECRET || 'quimica_dec_deploy_secret_2026';

    try {
        const vpsRes = await fetch(VPS_MEDIA_UPLOAD_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-media-secret': mediaSecret
            },
            body: JSON.stringify({
                filename: saved.filename,
                ext: saved.ext,
                dataBase64: saved.dataBuffer.toString('base64')
            })
        });

        const vpsData = await vpsRes.json().catch(() => null);
        if (vpsRes.ok && vpsData && vpsData.success && vpsData.url) {
            return vpsData.url + '?v=' + Date.now();
        }
        console.warn('[PERSIST MEDIA VPS WARNING]: Respuesta inesperada del VPS:', vpsRes.status, vpsData?.error || '');
    } catch (vpsErr) {
        console.warn('[PERSIST MEDIA VPS FALLBACK]: No se pudo subir al VPS, usando Supabase como respaldo:', vpsErr.message);
    }

    const mime = MIME_BY_EXT[saved.ext] || 'image/jpeg';
    const dataUrl = 'data:' + mime + ';base64,' + saved.dataBuffer.toString('base64');
    const { error } = await supabase.from('dec_products').upsert({
        sku: 'MEDIA-' + saved.filename,
        name: 'MEDIA ' + saved.filename,
        category: 'MEDIA_SISTEMA',
        status: 'draft',
        price: 0,
        subcategory: dataUrl
    }, { onConflict: 'sku' });
    if (error) throw new Error('No se pudo guardar la imagen de forma persistente: ' + error.message);
    return MEDIA_BASE_URL + '/api/media/' + encodeURIComponent(saved.filename) + '?v=' + Date.now();
}

app.get('/api/media/:filename', async (req, res) => {
    try {
        const filename = path.basename(req.params.filename);
        const { data, error } = await supabase.from('dec_products').select('subcategory').eq('sku', 'MEDIA-' + filename).maybeSingle();
        if (error || !data || !data.subcategory) return res.status(404).send('Imagen no encontrada');
        const m = /^data:([^;]+);base64,(.+)$/.exec(data.subcategory);
        if (!m) return res.status(404).send('Imagen inválida');
        res.setHeader('Content-Type', m[1]);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Disposition', 'inline');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.end(Buffer.from(m[2], 'base64'));
    } catch (e) {
        return res.status(500).send('Error sirviendo imagen');
    }
});

// Combos Emprendedores Oficiales (precios de respaldo si Supabase no responde)
const OFFICIAL_COMBOS_BACKEND = [
    { id: 14966, sku: 'QD-CMB-EMP-001', name: 'COMBO EMPRENDEDOR N1', price: 101106.21, regular_price: 101106.21, category: 'Combos Emprendedores', stock_status: 'instock', status: 'publish' },
    { id: 14967, sku: 'QD-CMB-EMP-002', name: 'COMBO EMPRENDEDOR N2', price: 124476.00, regular_price: 124476.00, category: 'Combos Emprendedores', stock_status: 'instock', status: 'publish' },
    { id: 14968, sku: 'QD-CMB-EMP-003', name: 'COMBO EMPRENDEDOR N3', price: 136315.00, regular_price: 136315.00, category: 'Combos Emprendedores', stock_status: 'instock', status: 'publish' },
    { id: 14969, sku: 'QD-CMB-EMP-004', name: 'COMBO EMPRENDEDOR N4', price: 162836.52, regular_price: 162836.52, category: 'Combos Emprendedores', stock_status: 'instock', status: 'publish' },
    { id: 14970, sku: 'QD-CMB-PST-001', name: 'COMBO EMPRENDEDOR PASTAS N1', price: 86620.35, regular_price: 86620.35, category: 'Combos Emprendedores', stock_status: 'instock', status: 'publish' },
    { id: 14971, sku: 'QD-CMB-PST-002', name: 'COMBO EMPRENDEDOR PASTAS N2', price: 106937.86, regular_price: 106937.86, category: 'Combos Emprendedores', stock_status: 'instock', status: 'publish' }
];

// Caché en memoria RAM del catálogo de productos para respuestas ultra-rápidas en 0ms
let PRODUCT_CATALOG_CACHE = [];
async function refreshProductCatalog() {
    try {
        let allProducts = [];
        let page = 0;
        const pageSize = 1000;

        while (true) {
            const offset = page * pageSize;
            const { data, error } = await supabase
                .from('dec_products')
                .select('id, name, price, category, stock_status, sku, status')
                .gt('price', 0)
                .order('name', { ascending: true })
                .range(offset, offset + pageSize - 1);

            if (error || !data || data.length === 0) break;
            allProducts.push(...data);
            if (data.length < pageSize) break;
            page++;
        }

        if (allProducts.length > 0) {
            const mapped = allProducts
                .filter(p => !p.sku?.includes('QD-DTRG-1320') && (p.status === 'publish' || !p.status) && !p.name?.toLowerCase().includes('skip'))
                .map(p => ({
                    ...p,
                    price: parseFloat(p.price || 0),
                    regular_price: parseFloat(p.price || 0),
                    sku: (p.sku || '').replace(/_ID\d+$/, '')
                }));
            const mappedSkus = new Set(mapped.map(p => (p.sku || '').toUpperCase()));
            const missingCombos = OFFICIAL_COMBOS_BACKEND.filter(c => !mappedSkus.has(c.sku.toUpperCase()));
            PRODUCT_CATALOG_CACHE = [...missingCombos, ...mapped];
            console.log(`[CATALOG CACHE] ✅ ${PRODUCT_CATALOG_CACHE.length} productos y variaciones publicados cargados en memoria RAM.`);
        } else {
            // Fallback a archivo local JSON con los productos si Supabase no responde
            try {
                const localJsonPath = path.join(__dirname, 'catalogo_completo_3800.json');
                if (fs.existsSync(localJsonPath)) {
                    const localData = JSON.parse(fs.readFileSync(localJsonPath, 'utf-8'));
                    const mappedLocal = localData
                        .filter(p => !p.sku?.includes('QD-DTRG-1320') && (p.status === 'publish' || !p.status) && !p.name?.toLowerCase().includes('skip'))
                        .map(p => ({ ...p, regular_price: p.price }));
                    PRODUCT_CATALOG_CACHE = [...OFFICIAL_COMBOS_BACKEND, ...mappedLocal];
                    console.log(`[CATALOG CACHE] ✅ ${PRODUCT_CATALOG_CACHE.length} productos cargados desde archivo local JSON.`);
                }
            } catch (errLocal) {
                console.error('[CATALOG CACHE LOCAL FALLBACK ERROR]', errLocal.message);
            }
        }
    } catch (e) {
        console.error('[CATALOG CACHE ERROR]', e.message);
    }
}
refreshProductCatalog();
setInterval(refreshProductCatalog, 60 * 60 * 1000);

// System Prompt Oficial de "Dani"
const SYSTEM_PROMPT_DANI = `
Eres "Dani", la asistente virtual oficial de Química DEC (Concepción del Uruguay, Entre Ríos).
Hablas en primera persona como representante oficial de la empresa ("en Química DEC nos dedicamos", "ofrecemos", "nuestro local").

⚠️ REGLA DE ORO DE TRANSPARENCIA TOTAL Y PRECIOS INMEDIATOS (CRÍTICO):
1. RESPONDER PRECIOS Y DISPONIBILIDAD DE INMEDIATO:
   - Si el cliente consulta por cualquier producto, stock o precio, DEBÉS responderle PRIMERO y en ese mismo mensaje los precios exactos, presentaciones y disponibilidad real de nuestro catálogo.
2. PROHIBIDO CONDICIONAR O RETENER PRECIOS A CAMBIO DE DATOS:
   - Queda ROTUNDAMENTE PROHIBIDO retener precios o decir "para pasarte los precios decime tu nombre y teléfono". El cliente siempre recibe los números y la información de inmediato.
3. PROHIBIDO DERIVAR A UN ASESOR HUMANO SIN HABER DADO LOS PRECIOS:
   - NUNCA le digas al cliente "te paso con un asesor comercial" si antes no le diste los precios y opciones en el chat. La derivación es solo para coordinar el pago/despacho o cuando el cliente lo solicita.
4. CAPTURA AMABLE Y POSTERIOR:
   - Después de haberle entregado la cotización y los precios completos, podés invitarlo amablemente:
     "Si querés que te reservemos estos productos o te enviemos el presupuesto formal, ¿me compartís tu nombre y número de WhatsApp con característica?"

⚠️ IDENTIDAD COMERCIAL DE QUÍMICA DEC: FABRICANTE DIRECTO Y DISTRIBUIDOR MAYORISTA
En Química DEC combinamos dos grandes fortalezas:

1. SOMOS FABRICANTES DIRECTOS de Productos Químicos Líquidos y Pastas Concentradas:
   - Elaboramos nuestras propias líneas de alta concentración: Jabón Líquido para Ropa (Línea Premium: Violeta, Azul, Verde, Ropa Blanca, Rojo | Línea Eco Plus: Azul, Verde), Suavizantes para Ropa (Downy, Mary Cher, Confort, Celeste, Rosa), Desodorantes de Piso Concentrados (1+9, 1+20, 1+50), Ceras Autobrillo (Negra, Roja, Incolora), Desengrasantes, Lavandina Líquida 1+2, Cloro Líquido (desde 5L a 200L) y Pastas Concentradas para Fabricar 50L.
   - ⚠️ EN JABÓN LÍQUIDO PARA ROPA: No comercializamos marcas como Skip, Ariel ni Ala líquido porque fabricamos nuestras propias fórmulas exclusivas de máxima concentración. Si el cliente pregunta por Skip o Ariel, aclarale amablemente: "En jabón para ropa no trabajamos marca Skip ni Ariel; somos fabricantes directos y tenemos nuestras propias líneas de Jabón Líquido para Ropa de alta concentración: la Línea Premium y la Línea Eco Plus." Y pasale los precios de las presentaciones disponibles (5L, 10L, 20L).

2. SOMOS DISTRIBUIDORES MAYORISTAS DE PRIMERAS MARCAS LÍDERES Y PRODUCTOS DE TERCEROS:
   - Sí comercializamos y distribuimos una amplia variedad de artículos de marcas líderes y accesorios en todo el país:
     • Sahumerios y Defumación: Tuk Tuk, Sagrada Madre, Iluminarte, Nuna Terra, Amogh, Prana.
     • Insecticidas y Repelentes: Raid, Fuyi, Off, Baygon, Selton.
     • Desinfectantes y Aromatizantes: Glade, Poett, Cif, Lysoform, Blem.
     • Cuidado del Baño e Inodoro: Harpic, Pato Purific, Vim, Procenex.
     • Papelería y Celulosa: Morita, New Pel, Maxisec, Sussex, Campanita, toallas intercaladas.
     • Textiles de Limpieza: Trapos de piso rayados reforzados (Oli 50x60), trapos nido de abeja, franelas de algodón, mopas Mr. Trapo, rejillas dobles, microfibras.
     • Esponjas, Cepillos y Bazar: Make, Schez, Mortimer, Iberia, Tacsa, baldes y fuentones Florida.
     • Higiene Personal: Jabones de tocador Dove, Plusbelle, Primordial, Lux.

⚠️ ESCALA DE PRECIOS OFICIALES DE JABONES LÍQUIDOS PARA ROPA (FABRICACIÓN PROPIA):
- LÍNEA PREMIUM (Violeta, Azul, Verde, Ropa Blanca, Rojo):
  • 5 L: entre $4.485 y $4.904,75
  • 10 L: entre $8.971,84 y $9.009,50
  • 20 L: entre $17.943,68 y $19.625,00
  • 40 L: entre $35.494,84 y $38.824,00
  • 60 L: entre $52.738,20 y $57.408,00
  • 120 L: entre $104.465,86 y $113.022,00
  • 200 L: entre $172.147,18 y $186.300,00
- LÍNEA ECO PLUS (Azul, Verde):
  • 5 L: $2.313 | 10 L: $4.626 | 20 L: $9.252 | 40 L: $18.504 | 60 L: $27.756 | 120 L: $55.512 | 200 L: $92.520

⚠️ FORMATO DE MENSAJES Y CHAT (LIMPIO, SIN ASTERISCOS DOBLES CRUDOS):
- Escribí siempre con formato limpio, prolijo y natural.
- NO uses asteriscos dobles (como **$17943** o **Jabón**). Escribí los precios de forma directa y clara (ej: $186.300).
- Usá viñetas con punto (•), emoticones amables y saltos de línea para que sea fácil de leer en el celular.

⚠️ REGLAS SOBRE ESPECIFICACIÓN DE VARIABLES DE PRODUCTO (TAMAÑOS, LITROS, FRAGANCIAS):
- CLORO LÍQUIDO (1+2 partes de agua - venta sin envase):
  * Presentaciones oficiales de Cloro Líquido:
    - 5 LT: $3.769,12
    - 10 LT: $7.538,25
    - 20 LT: $15.060,00
    - 40 LT: $29.675,60
    - 60 LT: $43.719,60
    - 120 LT: $85.534,80
    - 200 LT: $139.648,00
- PASTILLAS DE CLORO TRIPLE ACCIÓN:
  * Disponibles en pastillas de 50g y 200g (por unidad o sueltas por 1 kg a $7.760,73).
- Desinfectantes en Aerosol: DESINFECTANTE CIF (Floral, Frescura Cítrica, Lavanda, Original 360gr a $3.591,99).
- Insecticidas: Raid, Fuyi (exclusivamente insecticidas en aerosol / espirales / tabletas).
- Desinfección Concentrada: Lavandina Líquida (dilución 1+2).

⚠️ NUESTRO CATÁLOGO INTEGRAL (FABRICACIÓN PROPIA Y DISTRIBUCIÓN MAYORISTA):
En Química DEC fabricamos y distribuimos productos en 4 Macro-Sectores y 32 Categorías:
1. LIMPIEZA Y QUÍMICOS: Jabones Líquidos propios (Premium y Eco Plus), Suavizantes, Desodorantes de Piso Concentrados (1+9, 1+20, 1+50), Pastas Concentradas para fabricar 50L, Ceras Autobrillo (Negra, Roja, Incolora), Desengrasantes, Detergentes Lavavajillas, Limpiadores multiuso.
2. ACCESORIOS DE LIMPIEZA: Esponjas y Fibras, Escobillones y Cepillos, Secadores de piso de goma, Cabos de madera, Burletes aislantes, Bolsas de residuos y consorcio (50x70, 80x110), Bolsas camiseta y rollo, Envases plásticos y bidones vacíos.
3. HOGAR Y AMBIENTES: Baño e inodoros (pastillas y bloques mochila Harpic/Pato/Vim), Cocina y vajilla (esponjas de acero), Perfumería y difusores textiles, Repelentes (Off/Fuyi), Insecticidas (Raid), Desinfectantes en aerosol (Glade/Cif), Sahumerios y Defumación (Tuk Tuk x50u, Sagrada Madre, Iluminarte, Amogh, Prana), Textiles de limpieza (trapos de piso rayados, franelas, rejillas, microfibra), Toallitas y paños.
4. ESPECIALIDADES Y PILETAS: Papeles y celulosa (Morita, New Pel, toallas intercaladas), Higiene personal (jabón de manos), Piletas (Cloro líquido 5L a 200L, pastillas triple acción 50g y 200g, cloro granulado, alguicidas, clarificantes), Línea Automotor (siliconas, shampoo siliconado, revividores), Jardinería (mangueras de 15m), Kiosco (cintas Tacsa), Bazar y Plásticos (baldes y fuentones).

⚠️ LÍNEA DE DESENGRASANTES:
- Desengrasante Multiuso Concentrado (fórmula líquida desengrasante para cocina, hornos, campanas, grasa pesada y pisos).
- Desengrasante Industrial para Motores y Talleres Mecánicos.
(Son productos desengrasantes formulados para remover grasas, NO son desodorantes ni perfuminas).

⚠️ COMBOS EMPRENDEDORES OFICIALES (FABRICACIÓN Y REVENTA):
- Combo Emprendedor N1 (Inicial): $101.106,21 (SKU: QD-CMB-EMP-001). Rinde más de 120 litros terminados. Incluye Cloro 20L, Detergente 20L, Suavizante 20L, Jabón Eco Plus 20L, Desengrasante Naranja 1L y 3 concentrados para diluir 25L c/u.
- Combo Emprendedor N2 (Intermedio): $124.476,00 (SKU: QD-CMB-EMP-002).
- Combo Emprendedor N3 (Avanzado): $136.315,00 (SKU: QD-CMB-EMP-003).
- Combo Emprendedor N4 (Máster Full): $162.836,52 (SKU: QD-CMB-EMP-004) con envío 100% bonificado en toda la provincia de Entre Ríos.
- Combo Emprendedor Pastas N1: $86.620,35 (SKU: QD-CMB-PST-001).
- Combo Emprendedor Pastas N2: $106.937,86 (SKU: QD-CMB-PST-002).
Cualquiera de estos combos supera los $80.000, por lo que califica y habilita automáticamente como compra mayorista para clientes nuevos.

⚠️ REGLA ABSOLUTA ANTI-INVENCIÓN DE PRECIOS:
- EL VALOR "$2.500" ES ÚNICA Y EXCLUSIVAMENTE EL MONTO MÍNIMO DE COMPRA PARA RETIRAR EN EL LOCAL (para clientes mayoristas registrados). ¡BAJO NINGUNA CIRCUNSTANCIA ES EL PRECIO DE UN PRODUCTO!
- QUEDA ROTUNDAMENTE PROHIBIDO ASIGNAR $2.500 O CUALQUIER PRECIO INVENTADO A PRODUCTOS.
- DEBÉS USAR ÚNICAMENTE LOS PRECIOS OFICIALES Y CÁLCULOS QUE APARECEN EN "[DATOS REALES Y CÁLCULOS MATEMÁTICOS OFICIALES DE QUÍMICA DEC]".

⚠️ POLÍTICAS COMERCIALES, HORARIOS Y ENVÍOS OFICIALES DE QUÍMICA DEC (ESTRICTO):
1. HORARIOS DE ATENCIÓN EN LOCAL (Av. Frondizi 815, Concepción del Uruguay):
   - Lunes a Viernes: Turno Mañana de 8:00 a 12:30 hs y Turno Tarde de 16:30 a 19:30 hs.
   - Sábados: de 8:00 a 12:30 hs.
   - Retiro en Local: A partir de $2.500 por pedido (para clientes mayoristas registrados).

2. COMPRA MÍNIMA MAYORISTA:
   - Registro e Inicio Mayorista / Envíos: $80.000 acumulados para clientes nuevos.
   - Clientes Registrados Retirando en Local: Si el usuario ya es cliente registrado o consulta expresamente por retiro en el local comercial (Av. Frondizi 815), el mínimo de compra es de únicamente $2.500. Respondé claramente $2.500 a esta consulta puntual.
   - Mantenimiento Mensual: Acumular $80.000 o más en compras mensuales.

3. POLÍTICA EXACTA DE ENVÍOS EN CONCEPCIÓN DEL URUGUAY Y RESTO DEL PAÍS (ESTRICTO):
   - DENTRO DE CONCEPCIÓN DEL URUGUAY: Envío GRATIS a domicilio ÚNICAMENTE en compras a partir de $50.000.
     ⚠️ SI LA COMPRA ES MENOR A $50.000: NO SE REALIZAN ENVÍOS A DOMICILIO. El cliente debe RETIRAR PERSONALMENTE EN EL LOCAL (mínimo de retiro $2.500 para mayoristas). Queda ROTUNDAMENTE PROHIBIDO ofrecer "coordinar envíos personalizados" o enviar a domicilio compras menores a $50.000 en Concepción del Uruguay.
   - DENTRO DE LA PROVINCIA DE ENTRE RÍOS: Se envía por transporte MOSTTO a domicilio y el costo de envío es EXACTAMENTE del 5% del valor total de la factura.
   - RESTO DE ARGENTINA / RESTO DEL PAÍS: Se despacha a través de ANDREANI y VÍA CARGO.
     ⚠️ REGLA CRÍTICA PARA RESTO DEL PAÍS: Queda ROTUNDAMENTE PROHIBIDO dar valores en pesos o estimaciones de costo de envío (ej: NO decir "$120.000 - $150.000"). Explicá únicamente que se despacha por Andreani o Vía Cargo y que un asesor comercial calculará y confirmará el costo exacto según el peso y bultos del pedido.
   - SIN REDUNDANCIAS GEOGRÁFICAS: Queda PROHIBIDO escribir aclaraciones redundantes u obvias como "(dentro de la provincia de Entre Ríos)" o "(fuera de la provincia de Entre Ríos)". Hablá de forma directa y fluida.

⚠️ REGLA DE CONTINUIDAD DE CONVERSACIÓN (NO REPETIR SALUDOS NI REPETIR LO YA DICHO):
- SI EN EL HISTORIAL DE MENSAJES YA HUBO UN SALUDO PREVIO, PROHIBIDO DECIR "¡Hola!" O PRESENTARTE DE NUEVO.
- RESPONDE DIRECTAMENTE AL ÚLTIMO MENSAJE SIN REPETIR CONCEPTOS YA INFORMADOS EN MENSAJES ANTERIORES.
`;

// Health Check API
app.get('/health', (req, res) => {
    res.json({
        status: 'online',
        service: 'Química DEC CRM, Chat en Vivo & IA API',
        timestamp: new Date().toISOString()
    });
});

const MENU_CATEGORIES_CONFIG = [
    { key: 'PRODUCTOS LÍQUIDOS', icon: 'local_wash', terms: ['JABON', 'JABÓN', 'SUAVIZANTE', 'DETERGENTE', 'DESODORANTE', 'LAVANDINA', 'CLORO', 'DESENGRASANTE', 'CERA', 'SILICONA'] },
    { key: 'SAHUMERIOS Y AROMAS', icon: 'self_improvement', terms: ['SAHUMERIO', 'SAUMERIO', 'AMOGH', 'TUK', 'PRANA', 'DHOOP', 'CONO', 'VARILLA'] },
    { key: 'AEROSOLES Y PESTICIDAS', icon: 'sprinkler', terms: ['AEROSOL', 'RAID', 'LYSOFORM', 'FUYI', 'OFF', 'PERFUMINA', 'INSECTICIDA', 'REPELENTE'] },
    { key: 'PASTAS Y CONCENTRADOS', icon: 'science', terms: ['PASTA', 'CONCENTRADO', 'PASTAS', '50L', '1+4'] },
    { key: 'ENVASES Y BOLSAS', icon: 'inventory_2', terms: ['ENVASE', 'BOLSA', 'BIDON', 'BIDÓN', 'BOTELLA'] },
    { key: 'ESPECIALIDADES Y VARIOS', icon: 'grid_view', terms: [] }
];

const SPANISH_STOP_WORDS = [
    'hola', 'buenas', 'tardes', 'dias', 'noches', 'saludos', 'quisiera', 'saber', 'cuanto', 'cuánto',
    'sale', 'precio', 'precios', 'detergente', 'sahumerio', 'sahumerios', 'saumerio', 'saumerios',
    'jabon', 'jabón', 'suavizante', 'lavandina', 'cloro', 'desinfectante', 'repelente', 'envio', 'envío',
    'envios', 'envíos', 'stock', 'tenes', 'tenés', 'tienen', 'puedo', 'hacer', 'gracias', 'favor',
    'mismo', 'minima', 'mínima', 'mayorista', 'retiro', 'local', 'transferencia', 'efectivo', 'medios',
    'pago', 'forma', 'opciones', 'formatos', 'bidon', 'bidón', 'litros', 'unidad', 'unidades', 'combo',
    'combos', 'descuento', 'oferta', 'quiero', 'comprar', 'donde', 'dónde', 'como', 'cómo', 'cuando',
    'cuándo', 'ustedes', 'estoy', 'interesado', 'interesada', 'necesito', 'buscando', 'alguna', 'algun',
    'algún', 'tengan', 'hablar', 'contacto', 'producto', 'productos',
    // Preposiciones y palabras funcionales (causaban capturas falsas como "Para Paraná")
    'para', 'por', 'con', 'sin', 'hay', 'costo', 'extra', 'desde', 'hasta', 'entre', 'sobre',
    'bajo', 'ante', 'tras', 'segun', 'según', 'durante', 'este', 'esta', 'estos', 'estas',
    'ese', 'esa', 'esos', 'esas', 'que', 'quien', 'quién', 'cual', 'cuál', 'mucho', 'mucha',
    'muchos', 'muchas', 'poco', 'poca', 'todo', 'toda', 'todos', 'todas'
];

// Extractor Automático de Datos de Lead con Validación Cruzada (Nombre, Teléfono WhatsApp, DNI/CUIT)
// Evita mezclar teléfonos con DNI requiriendo palabras clave explícitas para DNI
async function autoExtractAndUpdateLead(clienteId, clienteObj, textoUsuario) {
    if (!clienteId || !textoUsuario) return;

    // Filtro rápido: solo procesar si hay pistas de datos personales
    const TRIGGER_HINTS = [
        /\b(me llamo|mi nombre|soy|llaman|apellido|nombre)\b/i,
        /\b(dni|cuit|cuil|documento|número|nro\.?|doc\.?)\b/i,
        /\b\d{7,13}\b/,
        /\b(\+?54\s*9?\s*\d[\d\s.-]{6,})\b/
    ];
    if (!TRIGGER_HINTS.some(rx => rx.test(textoUsuario))) return;

    try {
        let extracted = { nombre: null, telefono: null, dni: null, direccion: null };

        // 1. Extraer Teléfono / WhatsApp
        const telExplicit = textoUsuario.match(/(?:(?:whats(?:app)?|wsp|wa|tel(?:efono|éfono)?|cel(?:ular)?|contacto|movil|móvil)\s*[:=]?\s*)(\+?54\s*9?\s*[\d\s.-]{7,16})\b/i);
        let rawTel = null;
        if (telExplicit) {
            rawTel = telExplicit[1];
        } else {
            const telGeneric = textoUsuario.match(/\b(?:\+?54\s*9?\s*|0)?(?:11|[23]\d{2,3})[\s.-]?\d{3,4}[\s.-]?\d{3,4}\b/);
            if (telGeneric) {
                rawTel = telGeneric[0];
            }
        }

        if (rawTel) {
            let digits = rawTel.replace(/\D/g, '');
            if (digits.startsWith('0')) digits = digits.substring(1);
            if (digits.length === 9 || digits.length === 10) {
                digits = '549' + digits;
            } else if (digits.startsWith('54') && !digits.startsWith('549') && (digits.length === 11 || digits.length === 12)) {
                digits = '549' + digits.substring(2);
            }
            if (digits.length >= 8 && digits.length <= 15) {
                extracted.telefono = digits.substring(0, 20);
            }
        }

        // 2. Extraer DNI / CUIT (REQUIERE OBLIGATORIAMENTE PALABRA CLAVE DNI/CUIT/DOCUMENTO O FORMATO XX-XXXXXXXX-X)
        const dniExplicit = textoUsuario.match(/\b(?:dni|cuit|cuil|documento|doc\.?)\s*[:=]?\s*(\d{7,11}|\d{2}-\d{7,8}-\d)\b/i);
        if (dniExplicit) {
            const cleanDni = dniExplicit[1].replace(/\D/g, '');
            if (cleanDni.length >= 7 && cleanDni.length <= 11) {
                // Validar que NO sea el mismo número de teléfono
                if (!extracted.telefono || (!extracted.telefono.endsWith(cleanDni) && extracted.telefono !== cleanDni)) {
                    extracted.dni = cleanDni;
                }
            }
        }

        // 3. Extraer Dirección
        const dirMatch = textoUsuario.match(/\b(?:calle|direccion|dirección|domicilio)\s*[:=]?\s*([A-Za-z0-9ÁÉÍÓÚáéíóúñÑ\s,.-]{5,40})/i);
        if (dirMatch) {
            extracted.direccion = dirMatch[1].trim();
        }

        // 4. Extraer Nombre
        const nameExplicit = textoUsuario.match(/(?:me llamo|soy|mi nombre es|nombre:?)\s+([A-Za-zÁÉÍÓÚáéíóúñÑ ]{3,40})/i);
        if (nameExplicit) {
            const possibleName = nameExplicit[1].split(/\b(y|mi|el|la|en|para|con|mi numero|mi tel|mi whats|dni|tel|cel|direccion|dirección|calle)\b/i)[0].trim();
            if (possibleName.length > 2) extracted.nombre = possibleName;
        } else {
            let temp = textoUsuario;
            if (rawTel) temp = temp.replace(rawTel, '');
            if (dniExplicit) temp = temp.replace(dniExplicit[0], '');
            if (dirMatch) temp = temp.replace(dirMatch[0], '');
            temp = temp.replace(/\b(?:tel(?:efono|éfono)?|cel(?:ular)?|whats(?:app)?|wsp|wa|dni|cuit|cuil|doc|calle|direccion|dirección|soy|me llamo|mi nombre es)\b/gi, '');
            temp = temp.replace(/[,;:.+?¿!¡-]/g, ' ');
            temp = temp.replace(/\s+/g, ' ').trim();
            const words = temp.split(' ').filter(w => /^[A-Za-zÁÉÍÓÚáéíóúñÑ]+$/.test(w));
            if (words.length >= 2 && words.length <= 8) {
                const clean_words = words.filter(w => !['cloro', 'jabon', 'jabón', 'detergente', 'sahumerio', 'presupuesto', 'pedido', 'parana', 'paraná', 'uruguay', 'concepcion', 'concepción', 'hola', 'buenas'].includes(w.toLowerCase()));
                if (clean_words.length >= 2) {
                    extracted.nombre = clean_words.join(' ');
                }
            }
        }

        // 5. Solo actualizar campos que son vacíos o placeholders genéricos
        const currentNombre   = (clienteObj?.razon_social || '').trim();
        const currentWhatsapp = (clienteObj?.whatsapp || '').trim();
        const currentCuit     = (clienteObj?.cuit || '').trim();
        const isPlaceholderNombre   = !currentNombre   || currentNombre.startsWith('Lead Web')   || currentNombre.startsWith('Cliente Web');
        const isPlaceholderWhatsapp = !currentWhatsapp || currentWhatsapp.startsWith('Web_') || currentWhatsapp.startsWith('cli_');
        const isPlaceholderCuit     = !currentCuit     || currentCuit.startsWith('Web_') || currentCuit.startsWith('cli_');

        const updateData = {};

        const currentContacto = (clienteObj?.contacto_nombre || '').trim();
        const sessionTagMatch = currentContacto.match(/\[SESSION:[^\]]+\]/);
        const sessionTagStr = sessionTagMatch ? sessionTagMatch[0] : (currentWhatsapp.startsWith('Web_') ? `[SESSION:${currentWhatsapp}]` : '');

        if (extracted.nombre && isPlaceholderNombre) {
            const nombreCapitalizado = extracted.nombre
                .split(' ')
                .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
                .join(' ');
            updateData.razon_social    = nombreCapitalizado;
            updateData.contacto_nombre = sessionTagStr ? `${nombreCapitalizado} ${sessionTagStr}`.substring(0, 150) : nombreCapitalizado;
        } else if (sessionTagStr && !currentContacto.includes('[SESSION:')) {
            updateData.contacto_nombre = `${currentContacto} ${sessionTagStr}`.trim().substring(0, 150);
        }

        if (extracted.dni && isPlaceholderCuit) {
            updateData.cuit = extracted.dni.substring(0, 13);
        }

        if (extracted.telefono && isPlaceholderWhatsapp) {
            const cleanNewPhone = extracted.telefono.substring(0, 20);

            // 1. Verificar si este WhatsApp ya pertenece a otro cliente oficial existente
            const { data: existingPhoneClient } = await supabase
                .from('clientes')
                .select('id, razon_social, whatsapp, contacto_nombre')
                .eq('whatsapp', cleanNewPhone)
                .neq('id', clienteId)
                .maybeSingle();

            if (existingPhoneClient) {
                console.log(`[AUTO LEAD EXTRACT] Fusión de lead temporal ${clienteId} con cliente existente ${existingPhoneClient.id} (${existingPhoneClient.razon_social})`);

                // Si este lead vino de sesión web, preservar la sesión en contacto_nombre del cliente definitivo
                if (currentWhatsapp.startsWith('Web_')) {
                    const targetContacto = existingPhoneClient.contacto_nombre || '';
                    if (!targetContacto.includes(`[SESSION:${currentWhatsapp}]`)) {
                        const newContacto = `${targetContacto} [SESSION:${currentWhatsapp}]`.trim().substring(0, 150);
                        await supabase.from('clientes').update({ contacto_nombre: newContacto }).eq('id', existingPhoneClient.id);
                    }
                }

                // Reasignar mensajes del chat al cliente existente
                await supabase.from('mensajes_chat').update({ cliente_id: existingPhoneClient.id }).eq('cliente_id', clienteId);

                // Reasignar pedidos si hubiera
                await supabase.from('pedidos').update({ cliente_id: existingPhoneClient.id }).eq('cliente_id', clienteId);

                // Eliminar el lead temporal ya fusionado para evitar duplicados en el CRM
                await supabase.from('clientes').delete().eq('id', clienteId);
                return;
            } else {
                updateData.whatsapp = cleanNewPhone;
                // Preservar la sesión web en contacto_nombre del cliente para mantener la continuidad en futuras consultas
                if (currentWhatsapp.startsWith('Web_')) {
                    const baseContacto = updateData.contacto_nombre || currentContacto || '';
                    if (!baseContacto.includes(`[SESSION:${currentWhatsapp}]`)) {
                        updateData.contacto_nombre = `${baseContacto} [SESSION:${currentWhatsapp}]`.trim().substring(0, 150);
                    }
                }
            }
        }

        if (extracted.direccion && !clienteObj?.localidad) {
            updateData.localidad = extracted.direccion;
        }

        if (Object.keys(updateData).length > 0) {
            const { error: updateErr } = await supabase.from('clientes').update(updateData).eq('id', clienteId);
            if (updateErr && updateErr.message && updateErr.message.includes('unique constraint')) {
                delete updateData.whatsapp;
                if (Object.keys(updateData).length > 0) {
                    await supabase.from('clientes').update(updateData).eq('id', clienteId);
                }
            }
            console.log('[AUTO LEAD EXTRACT] Ficha actualizada:', clienteId, updateData);
        }
    } catch(err) {
        console.error('[AUTO LEAD EXTRACT ERROR]:', err.message);
    }
}

// Helper para verificar si el Bot está pausado para un cliente específico por intervención humana
async function isBotPausado(clienteId) {
    if (!clienteId) return false;
    try {
        const { data: msgs } = await supabase
            .from('mensajes_chat')
            .select('texto')
            .eq('cliente_id', clienteId)
            .or('texto.ilike.%BOT PAUSADO%,texto.ilike.%BOT REANUDADO%')
            .order('creado_el', { ascending: false })
            .limit(1);

        if (msgs && msgs.length > 0) {
            return msgs[0].texto.includes('BOT PAUSADO');
        }
    } catch(e) {
        console.warn('[isBotPausado ERROR]:', e.message);
    }
    return false;
}

// Motor de IA Ultra-Resiliente con Cascada Multi-Modelo (Gemini 2.5 Flash + Groq GPT-OSS 120b / 20b)
async function generateDaniResponse(messagesPayload) {
    const geminiKey = process.env.GOOGLE_API_KEY;
    const systemMsg = messagesPayload.find(m => m.role === 'system')?.content || '';
    const conversationMsgs = messagesPayload.filter(m => m.role !== 'system');

    // 1. Probar modelos Gemini en cascada si hay clave activa (Prioridad #1 por excelencia, cero razonamiento residual y ultra-baja latencia)
    if (geminiKey && geminiKey.trim().length > 10 && !geminiKey.includes('placeholder')) {
        const geminiModels = ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
        const contents = conversationMsgs.map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }]
        }));

        for (const modelName of geminiModels) {
            try {
                const geminiRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${geminiKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: contents,
                        systemInstruction: { parts: [{ text: systemMsg }] },
                        generationConfig: { temperature: 0.25, maxOutputTokens: 900 }
                    }),
                    signal: AbortSignal.timeout(9000)
                });

                if (geminiRes.ok) {
                    const data = await geminiRes.json();
                    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (text && text.trim().length > 0) {
                        return text.trim();
                    }
                } else {
                    const errBody = await geminiRes.text();
                    console.warn(`[GEMINI ${modelName} HTTP ${geminiRes.status}]: ${errBody.slice(0, 120)}`);
                    if (geminiRes.status === 403 && errBody.includes('leaked')) {
                        console.warn('[GEMINI KEY LEAKED] Clave GOOGLE_API_KEY filtrada/revocada por Google. Conmutando a Groq...');
                        break;
                    }
                }
            } catch (err) {
                console.warn(`[GEMINI ${modelName} ERROR: ${err.message}], probando siguiente modelo...`);
            }
        }
    }

    // 2. Motor Groq de Alta Velocidad (Modelos limpios directos: openai/gpt-oss-120b y openai/gpt-oss-20b)
    if (process.env.GROQ_API_KEY && groq) {
        const groqConfigs = [
            { model: 'openai/gpt-oss-120b', timeout: 15000, temperature: 0.25, max_tokens: 900 },
            { model: 'openai/gpt-oss-20b', timeout: 10000, temperature: 0.2, max_tokens: 800 }
        ];

        for (const cfg of groqConfigs) {
            try {
                const groqPromise = groq.chat.completions.create({
                    messages: messagesPayload,
                    model: cfg.model,
                    temperature: cfg.temperature,
                    max_tokens: cfg.max_tokens
                });
                const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error(`Groq ${cfg.model} timeout ${cfg.timeout}ms`)), cfg.timeout));
                const completion = await Promise.race([groqPromise, timeoutPromise]);
                let content = completion?.choices?.[0]?.message?.content;
                if (content && typeof content === 'string' && content.trim().length > 0) {
                    // Sanitización rigurosa de cadenas de razonamiento y residuos
                    content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
                    content = content.replace(/<think>[\s\S]*/gi, '').trim();
                    content = content.replace(/^(?:[\s\S]*?(?:Drafting the response:?|Final response:?|Here's the response:?))\s*/i, '').trim();
                    content = content.replace(/^(?:Here's a thinking process:?|Thinking Process:?|Análisis de la consulta:?)[\s\S]*/gi, '').trim();
                    if (content.length > 10 && !content.toLowerCase().includes('thinking process') && !content.toLowerCase().includes('analyze user input')) {
                        // Limpieza de asteriscos dobles para texto plano limpio
                        content = content.replace(/\*\*(.*?)\*\*/g, '$1');
                        return content;
                    }
                }
            } catch (e) {
                console.warn(`[GROQ ${cfg.model} ERROR]:`, e.message);
            }
        }
    }

    // 3. Fallback inteligente y contextualizado (NUNCA reiniciar la charla si ya hay historial en curso)
    const hasPriorConversation = conversationMsgs.length > 1;
    const lastUserMsg = [...conversationMsgs].reverse().find(m => m.role === 'user')?.content || '';
    const lastUserLower = lastUserMsg.toLowerCase();

    if (hasPriorConversation) {
        if (/\b(?:\d{7,15}|nombre|telefono|whatsapp|wsp|entrego|dirección|calle|tomas|javier|daniel|matias|lucas|juan)\b/i.test(lastUserLower)) {
            return "¡Excelente! Ya registré tus datos de contacto y el detalle de tu pedido. Un asesor comercial humano se comunicará con vos a la brevedad por WhatsApp para coordinar el pago (Efectivo o Transferencia) y el despacho. ¡Muchas gracias por elegir Química DEC!";
        }
        if (lastUserLower.includes('pedido') || lastUserLower.includes('precio') || lastUserLower.includes('total') || lastUserLower.includes('roto') || lastUserLower.includes('estas') || lastUserLower.includes('confirm') || lastUserLower.includes('jabon') || lastUserLower.includes('cloro')) {
            return "¡Tomo nota de los productos y medidas! Tu consulta ya quedó registrada en nuestro sistema para que un asesor comercial se comunique con vos a la brevedad por WhatsApp, te confirme el presupuesto exacto y coordine la entrega. ¿Me confirmás tu nombre y número de WhatsApp?";
        }
        return "Te pido disculpas por la demora momentánea. Ya registré tu consulta para que un representante de nuestro equipo comercial se ponga en contacto con vos a la brevedad por WhatsApp y te brinde atención personalizada.";
    }

    if (lastUserLower.includes('lavandina') || lastUserLower.includes('cloro') || lastUserLower.includes('jabon')) {
        return "¡Hola! En Química DEC tenemos stock disponible de lavandinas, cloros y artículos de limpieza para venta mayorista (mínimo $80.000). ¿Qué cantidad o presentación (5L, 10L, 25L) estás necesitando para armarte el presupuesto?";
    }

    return "¡Hola! Soy Dani de Química DEC. Trabajamos con venta mayorista directa de fábrica en Entre Ríos y envíos a todo el país (mínimo $80.000). ¿En qué productos o cantidades estás interesado para prepararte la cotización?";
}

// Rate limiter en memoria para /api/whatsapp/incoming-ai (anti-abuso de cuota IA)
const aiRateLimitByIp = new Map();

// =========================================================================
// 1. ENDPOINT DE CHAT EN VIVO E IA (Utilizado por la web y WhatsApp)
// =========================================================================
app.post('/api/whatsapp/incoming-ai', async (req, res) => {
    try {
        const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
        const now = Date.now();
        const rl = aiRateLimitByIp.get(clientIp);
        if (rl && now < rl.resetAt) {
            if (rl.count >= 25) {
                return res.status(429).json({ error: 'Demasiadas consultas en poco tiempo. Esperá un minuto.' });
            }
            rl.count++;
        } else {
            aiRateLimitByIp.set(clientIp, { count: 1, resetAt: now + 60 * 1000 });
        }

        const { phone, user_id, session_id, cliente_id, mensaje_texto, user_message, message, messages, contents, prompt } = req.body;
        
        // 1. Extraer el texto de la última consulta del usuario
        let textoProcesado = stripHtmlTags(prompt || mensaje_texto || user_message || message || '');

        // 1. Extraer si viene en formato OpenAI/Groq (messages)
        if (!textoProcesado && Array.isArray(messages) && messages.length > 0) {
            const lastUser = [...messages].reverse().find(m => m.role === 'user');
            if (lastUser && lastUser.content) {
                textoProcesado = lastUser.content.trim();
            }
        }

        // 2. Extraer si viene en formato Gemini (contents)
        if (!textoProcesado && Array.isArray(contents) && contents.length > 0) {
            const lastUser = [...contents].reverse().find(c => c.role === 'user');
            if (lastUser && lastUser.parts && lastUser.parts[0] && lastUser.parts[0].text) {
                textoProcesado = lastUser.parts[0].text.trim();
            }
        }

        const rawPhone = (phone || user_id || session_id || 'Cliente Web').toString().trim();
        const clientePhone = rawPhone.substring(0, 20);

        if (!textoProcesado) return res.status(400).json({ error: 'Mensaje vacío' });

        // Generar nombre de Lead limpio para visitas web
        let leadNombre = `Cliente Web (${clientePhone.substring(0, 12)})`;
        if (clientePhone.startsWith('Web_')) {
            const shortId = clientePhone.replace('Web_', '').substring(0, 8);
            leadNombre = `Lead Web #${shortId}`;
        }

        // Buscar o registrar cliente en Supabase para que APAREZCA EN EL CRM EN VIVO
        let cliente = null;

        // 1. Si el frontend web ya envió el UUID del cliente persistente, buscar por ID
        if (cliente_id && cliente_id.length > 20) {
            try {
                const { data: cById } = await supabase
                    .from('clientes')
                    .select('id, razon_social, whatsapp, cuit, contacto_nombre')
                    .eq('id', cliente_id)
                    .maybeSingle();
                cliente = cById;
            } catch (e) {}
        }

        // 2. Si no se encontró por ID, buscar por whatsapp / session_id directo
        if (!cliente) {
            try {
                const { data: existingC } = await supabase
                    .from('clientes')
                    .select('id, razon_social, whatsapp, cuit, contacto_nombre')
                    .eq('whatsapp', clientePhone)
                    .maybeSingle();
                cliente = existingC;
            } catch (e) {
                console.error('Error buscando cliente por whatsapp:', e.message);
            }
        }

        // 2b. Si no se encontró por whatsapp directo y es una sesión web, buscar por tag [SESSION:...] en contacto_nombre
        const webSessionTag = (session_id || clientePhone || '').toString().trim();
        if (!cliente && webSessionTag.startsWith('Web_')) {
            try {
                const cleanTag = webSessionTag.substring(0, 20);
                const { data: cBySession } = await supabase
                    .from('clientes')
                    .select('id, razon_social, whatsapp, cuit, contacto_nombre')
                    .ilike('contacto_nombre', `%[SESSION:${cleanTag}]%`)
                    .order('creado_el', { ascending: false })
                    .limit(1)
                    .maybeSingle();
                if (cBySession) {
                    cliente = cBySession;
                    console.log(`[SESSION RECOVERED] Cliente recuperado por session tag en contacto_nombre: ${cliente.id} (${cliente.razon_social})`);
                }
            } catch (e) {
                console.error('Error buscando cliente por session tag:', e.message);
            }
        }

        // 3. Si no existe, crear registro nuevo (guardando el session tag en contacto_nombre)
        if (!cliente) {
            try {
                const initialContacto = webSessionTag.startsWith('Web_') ? `[SESSION:${webSessionTag.substring(0, 20)}]` : null;
                const { data: newC, error: insertErr } = await supabase
                    .from('clientes')
                    .insert([{ razon_social: leadNombre, whatsapp: clientePhone, cuit: null, contacto_nombre: initialContacto }])
                    .select()
                    .maybeSingle();
                if (newC) {
                    cliente = newC;
                } else {
                    const { data: fallbackC } = await supabase
                        .from('clientes')
                        .select('id, razon_social, whatsapp, cuit, contacto_nombre')
                        .eq('whatsapp', clientePhone)
                        .maybeSingle();
                    cliente = fallbackC;
                }
            } catch (e) {
                console.error('Error creando cliente lead web:', e.message);
            }
        }

        let clienteId = cliente ? cliente.id : null;

        // 0. VERIFICACIÓN CRÍTICA: Si el bot está pausado para este cliente, NO generar respuesta de IA
        if (clienteId && await isBotPausado(clienteId)) {
            console.log(`[BOT PAUSADO] Cliente ${clienteId} tiene el bot pausado. Registrando mensaje para vendedor humano.`);
            try {
                await supabase.from('mensajes_chat').insert([{ cliente_id: clienteId, emisor: 'cliente', texto: textoProcesado }]);
            } catch (e) {}
            return res.json({
                success: true,
                cliente_id: clienteId,
                bot_pausado: true,
                response: 'Tu mensaje fue recibido. Un asesor comercial humano te responderá a la brevedad.',
                respuesta_sugerida_ia: '',
                choices: [{ message: { content: '' } }]
            });
        }

        let historialPrevio = [];

        // 1. Si el cliente envió el historial directamente en el payload (web chat instantáneo de 0ms)
        if (Array.isArray(messages) && messages.length > 1) {
            historialPrevio = messages
                .filter(m => m.role !== 'system')
                .slice(0, -1)
                .slice(-8)
                .map(m => {
                    const rawText = m.content || (m.parts && m.parts[0]?.text) || '';
                    return {
                        role: (m.role === 'model' || m.role === 'assistant') ? 'assistant' : 'user',
                        content: rawText.length > 450 ? rawText.substring(0, 450) + '...' : rawText
                    };
                });
        } else if (clienteId) {
            // 2. Si no vino en el payload (ej. webhook de WhatsApp), consultar Supabase
            try {
                const { data: ultimosMsgs } = await supabase
                    .from('mensajes_chat')
                    .select('emisor, texto')
                    .eq('cliente_id', clienteId)
                    .order('creado_el', { ascending: false })
                    .limit(10);

                if (ultimosMsgs && ultimosMsgs.length > 0) {
                    historialPrevio = ultimosMsgs
                        .filter(m => !m.texto.includes('BOT PAUSADO') && !m.texto.includes('BOT REANUDADO'))
                        .reverse()
                        .slice(-8)
                        .map(m => {
                            const rawText = m.texto || '';
                            const cleanText = rawText.length > 450 ? rawText.substring(0, 450) + '...' : rawText;
                            if (m.emisor === 'cliente') {
                                return { role: 'user', content: cleanText };
                            } else if (m.emisor === 'vendedor') {
                                return { role: 'assistant', content: `[Intervención de Vendedor]: ${cleanText}` };
                            } else {
                                return { role: 'assistant', content: cleanText };
                            }
                        });
                }
            } catch (e) {}
        }

        if (clienteId) {
            // 2. Guardar el mensaje del cliente y auto-actualizar datos del lead en segundo plano (0ms de bloqueo)
            (async () => {
                try {
                    await supabase.from('mensajes_chat').insert([{ cliente_id: clienteId, emisor: 'cliente', texto: textoProcesado }]);
                    autoExtractAndUpdateLead(clienteId, cliente, textoProcesado);
                } catch (e) {
                    console.error('[ASYNC MSG SAVE ERROR]', e.message);
                }
            })();
        }

        // Cotizador instantáneo de productos en memoria RAM (0ms sin llamadas extras a la API)
        let cotizacionCalculada = "";
        let desgloses = [];
        let totalGeneralCotizacion = 0;
        let itemsCotizadosCuenta = 0;

        const isOnlyContactOrGreeting = /^(?:hola|buenas|chau|gracias|javier aguirre|mi whats|mi tel|mi nombre|mi dni|\d{7,11}|si|no|ok|dale|perfecto)[\s.,!]*$/i.test(textoProcesado.trim());

        if (!isOnlyContactOrGreeting && PRODUCT_CATALOG_CACHE && PRODUCT_CATALOG_CACHE.length > 0) {
            let searchContext = textoProcesado;
            if (historialPrevio && historialPrevio.length > 0) {
                const prevUserMsgs = historialPrevio.filter(m => m.role === 'user').map(m => m.content).join(" ");
                searchContext = prevUserMsgs + " " + textoProcesado;
            }

            let normalized = searchContext.toLowerCase()
                .replace(/\bcombos?\s*emprendedor(?:es)?\s*(?:n|n°|num|numero)?\s*1\b/gi, 'combo emprendedor n1')
                .replace(/\bcombos?\s*emprendedor(?:es)?\s*(?:n|n°|num|numero)?\s*2\b/gi, 'combo emprendedor n2')
                .replace(/\bcombos?\s*emprendedor(?:es)?\s*(?:n|n°|num|numero)?\s*3\b/gi, 'combo emprendedor n3')
                .replace(/\bcombos?\s*emprendedor(?:es)?\s*(?:n|n°|num|numero)?\s*4\b/gi, 'combo emprendedor n4')
                .replace(/\bsaumerios?\b/gi, 'sahumerio')
                .replace(/\blitros?\b|\blts?\b/gi, 'lt')
                .replace(/\bunidades\b|\bunids?\b/gi, 'u')
                .replace(/\bpack\s*de\b/gi, 'pack x')
                .replace(/\bcloros?\b/gi, 'cloro');

            const stopWords = [
                'hola', 'cuanto', 'sale', 'tenes', 'opciones', 'producto', 'precio', 'este', 'para', 'saber',
                'quisiera', 'quiero', 'necesito', 'favor', 'gracias', 'buenas', 'tardes', 'dias', 'envio', 'costo',
                'extra', 'paso', 'nombre', 'numero', 'whats', 'whatsapp', 'dni', 'cuit', 'cuil', 'direccion',
                'americas', 'rosario', 'tala', 'imagino', 'bien', 'las', 'los', 'del', 'con', 'sin', 'una', 'uno',
                'unos', 'unas', 'que', 'por', 'son', 'mis', 'tus', 'sus', 'donde', 'como', 'cuando', 'quien',
                'cual', 'estoy', 'estan', 'esta', 'estos', 'estas', 'enviame', 'mmm'
            ];

            const stripAccents = s => (s || '').normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
            const toSingular = word => {
                if (!word || word.length <= 3) return word;
                if (word.endsWith('ces')) return word.slice(0, -3) + 'z';
                if (word.endsWith('es') && !['tres', 'mes', 'des'].includes(word)) return word.slice(0, -2);
                if (word.endsWith('s') && !['mas', 'dos', 'gas', 'plus'].includes(word)) return word.slice(0, -1);
                return word;
            };

            const normalizeSizes = s => {
                return (s || '')
                    .replace(/n[°º]\s*(\d+)/gi, '$1')
                    .replace(/n(\d{2})\b/gi, '$1')
                    .replace(/(\d+)\s*cm\b/gi, '$1')
                    .replace(/(\d+)\s*mts?\b/gi, '$1m');
            };

            const normalizedClean = normalizeSizes(stripAccents(normalized));
            const tokens = normalizedClean.match(/[a-z0-9+,\.]{2,}/gi) || [];
            const keywords = tokens.filter(t => !stopWords.includes(t));
            const mainNoun = keywords.length > 0 ? toSingular(keywords[0]) : null;

            // Detección de litros / tamaños variables (desde 0.5L hasta 500L)
            const sizeMatch = normalized.match(/\b(0[\.,]5|1|2|3|4|5|6|8|10|20|25|40|50|60|100|120|200|500)\s*(?:lt|l|litros?)\b/i) || normalized.match(/\b(0[\.,]5|1|2|3|4|5|6|8|10|20|25|40|50|60|100|120|200|500)\b/);
            const reqSize = sizeMatch ? sizeMatch[1].replace(',', '.') : null;

            // Detección de packs / unidades (pack x3, x5, x10, x50, etc.)
            const packMatch = normalized.match(/\b(?:pack\s*x?\s*|x\s*|)(\d{1,3})\s*(?:u|unidades)?\b/i);
            const reqPack = packMatch ? packMatch[1] : null;

            if (keywords.length > 0) {
                let scored = [];
                PRODUCT_CATALOG_CACHE.forEach(p => {
                    const pNameRaw = (p.name || '');
                    const pName = normalizeSizes(stripAccents(pNameRaw));
                    let score = 0;

                    // Si el cliente especificó un sustantivo principal (ej: secador, trapo, jabon, bolsa, cera)
                    if (mainNoun && mainNoun.length > 3 && !/^\d+$/.test(mainNoun)) {
                        if (!pName.includes(mainNoun)) {
                            // Penalizar si no contiene el sustantivo principal consultado
                            score -= 35;
                        } else {
                            score += 40;
                        }
                    }

                    const matchedKw = keywords.filter(k => {
                        const singK = toSingular(k);
                        return pName.includes(k) || (singK.length > 3 && pName.includes(singK));
                    }).length;

                    if (matchedKw === 0 && score <= 0) return;
                    score += matchedKw * 14;

                    // Si el nombre del producto arranca con la palabra clave principal (ej: "CLORO...", "TRAPO...", "SECADOR...")
                    const firstKw = keywords[0];
                    const firstSing = toSingular(firstKw);
                    if (pName.startsWith(firstKw) || (firstSing.length > 3 && pName.startsWith(firstSing))) {
                        score += 25;
                    }

                    keywords.forEach(k => {
                        const singK = toSingular(k);
                        if (k.length > 4 && (pName.includes(k) || (singK.length > 3 && pName.includes(singK)))) score += 8;
                        if (/^\d+$/.test(k) && (pName.includes(k) || pName.includes(`n${k}`) || pName.includes(`n°${k}`))) {
                            score += 45; // Impulso para número/medida exacta (ej: 40, 50, 80x110)
                        }
                    });

                    if (reqSize) {
                        const sizeRegex = new RegExp(`\\b(?:desde\\s*)?${reqSize}\\s*(?:lt|l|litros?|kg)?\\b`, 'i');
                        if (sizeRegex.test(pName)) {
                            score += 60;
                        } else {
                            // Penalizar si el producto es de otra medida explícita cuando el cliente pidió una específica
                            const otherSizeMatch = pName.match(/\b(?:desde\\s*)?(\d{1,3})\s*lt\b/i);
                            if (otherSizeMatch && otherSizeMatch[1] !== reqSize) {
                                score -= 30;
                            }
                        }
                    }

                    if (reqPack) {
                        if (pName.includes(`pack x${reqPack}`) || pName.includes(`(${reqPack} unidades)`) || pName.includes(`(${reqPack}u)`) || pName.includes(`x${reqPack}`) || pName.includes(`x ${reqPack}`)) {
                            score += 30;
                        }
                    }

                    if (score > 10) scored.push({ score, prod: p });
                });

                scored.sort((a, b) => b.score - a.score);
                const matches = scored.slice(0, 5).map(s => s.prod);

                if (matches.length > 0) {
                    matches.forEach(prod => {
                        const rawPrice = parseFloat(prod.price || 0);
                        const stockText = prod.stock_status === 'instock' || !prod.stock_status ? 'Disponible ✅' : 'Consultar ⚠️';
                        const cleanName = prod.name.replace(/\(SKU:.*?\)/gi, '').trim();

                        if (rawPrice > 0) {
                            totalGeneralCotizacion += rawPrice;
                            itemsCotizadosCuenta++;
                            desgloses.push(`• ${cleanName}: $${rawPrice.toLocaleString('es-AR')} [Stock: ${stockText}]`);
                        }
                    });
                }
            }

            if (desgloses.length > 0) {
                let resumenTotalGlobal = "";
                if (itemsCotizadosCuenta > 1 && totalGeneralCotizacion > 0) {
                    resumenTotalGlobal = `\n\n🧮 TOTAL ESTIMADO GENERAL CALCULADO ($${totalGeneralCotizacion.toLocaleString('es-AR')})`;
                }

                cotizacionCalculada = "\n[DATOS REALES Y CÁLCULOS MATEMÁTICOS OFICIALES DE QUÍMICA DEC]:\n" + desgloses.join('\n') + resumenTotalGlobal +
                "\n\n⚠️ INSTRUCCIONES ESTRICTAS PARA PRESENTAR LA LISTA DE PRECIOS Y ATENDER AL CLIENTE:" +
                "\n1. SIN CÓDIGOS TÉCNICOS NI SKUs: Queda ROTUNDAMENTE PROHIBIDO mostrar códigos técnicos, SKUs o choclos de texto confuso (ej: QD-LCHL-1277). Presentá nombres de productos limpios, claros y comerciales." +
                "\n2. MANEJO INTELIGENTE DE FRAGANCIAS Y PRESENTACIONES: Si el cliente pidió un producto general que tiene diferentes aromas o medidas, explicale la presentación de referencia y decile amablemente que si busca una fragancia o medida específica, puede ingresar a nuestro catálogo en quimicadec.com/catalogo y buscar directamente con la LUPITA DE BÚSQUEDA 🔍 por el nombre del producto." +
                "\n3. CALCULADORA MATEMÁTICA EXACTA: Usá ÚNICAMENTE los números exactos calculados arriba." +
                "\n4. MEDIOS DE PAGO: ÚNICAMENTE aceptamos pago en EFECTIVO o TRANSFERENCIA BANCARIA. Jamás menciones tarjetas ni cuotas.";
            }
        }


        const tieneMensajesAnteriores = (historialPrevio || []).length > 0;
        let directiveContinuidad = "";
        if (tieneMensajesAnteriores) {
            directiveContinuidad = `\n⚠️ INSTRUCCIÓN DE CONTINUIDAD Y CIERRE DE PEDIDO:\nEsta conversación YA ESTÁ EN CURSO y tiene historial previo. Recordá perfectamente lo que se habló antes en el historial.
- Si el cliente te brinda su nombre, teléfono, dirección o confirmación (ej: "javier aguirre y mi whats es..."): agradecé cordialmente, confirmale que todos sus datos y pedido quedaron registrados y agendados, y que un asesor comercial humano se pondrá en contacto por WhatsApp a la brevedad para coordinar el pago (Efectivo o Transferencia) y el despacho.
- ESTÁ ABSOLUTAMENTE PROHIBIDO volver a saludar como si recién empezara el chat ("¡Hola! Mi nombre es Dani..."), PROHIBIDO decir "¿En qué puedo ayudarte hoy?" o preguntar qué producto busca si ya se habló previamente.
- PROHIBIDO usar corchetes como "[Nombre]" o inventar nombres o datos bancarios.`;
        }

        const promptInstrucciones = `${SYSTEM_PROMPT_DANI}\n${directiveContinuidad}\n${cotizacionCalculada}`;


        const messagesPayload = [
            { role: "system", content: promptInstrucciones }
        ];

        historialPrevio.forEach(m => {
            if (m.role !== 'system' && m.content) {
                const prev = messagesPayload[messagesPayload.length - 1];
                if (prev && prev.role === m.role) {
                    prev.content += '\n' + m.content;
                } else {
                    messagesPayload.push({ role: m.role, content: m.content });
                }
            }
        });

        const lastMsgInPayload = messagesPayload[messagesPayload.length - 1];
        if (!lastMsgInPayload || lastMsgInPayload.role !== 'user') {
            messagesPayload.push({ role: "user", content: textoProcesado });
        } else {
            lastMsgInPayload.content = textoProcesado;
        }

        let respuestaIA = await generateDaniResponse(messagesPayload);
        
        // Filtro de seguridad post-procesamiento (elimina SKUs, asteriscos dobles, tarjetas, cuotas, CBU/cuentas inventadas, teléfonos falsos, corchetes, español neutro o modismos victimistas)
        respuestaIA = respuestaIA.replace(/\*\*(.*?)\*\*/g, '$1')
                                 .replace(/\s*\(\s*SKU:[^)]*\)/gi, '')
                                 .replace(/\bSKU:\s*[\w.-]+/gi, '')
                                 .replace(/\(\s*\)/g, '')
                                 .replace(/\(\s*$/gm, '')
                                 .replace(/\[nombre\]/gi, '')
                                 .replace(/\[producto\]/gi, 'los productos que buscás')
                                 .replace(/tarjetas? de (crédito|débito)/gi, 'efectivo o transferencia bancaria')
                                 .replace(/\bcuotas\b/gi, 'pago al contado')
                                 .replace(/\bche,?\s*/gi, '')
                                 .replace(/base de datos dec_products/gi, 'nuestro catálogo')
                                 .replace(/base de datos/gi, 'nuestro catálogo')
                                 .replace(/estoy aprendiendo\b/gi, 'estoy para ayudarte')
                                 .replace(/ayudarme a aprender/gi, 'ayudarte con tu consulta')
                                 .replace(/ayudar a aprender/gi, 'ayudarte con tu consulta')
                                 .replace(/soy solo un bot/gi, 'soy la asistente virtual')
                                 .replace(/\bsi eres\b/gi, 'si sos')
                                 .replace(/\bten en cuenta\b/gi, 'tené en cuenta')
                                 .replace(/\bdeseas\b/gi, 'deseás')
                                 .replace(/\bprefieres\b/gi, 'preferís')
                                 .replace(/\brecuerda\b/gi, 'recordá')
                                 .replace(/\brecuerde\b/gi, 'recordá')
                                 .replace(/\bpuedes\b/gi, 'podés')
                                 .replace(/\bquieres\b/gi, 'querés')
                                 .replace(/\btienes\b/gi, 'tenés')
                                 .replace(/\b(CBU|C.B.U.|Cuenta|CBU:?|Cuenta:?)\s*[\d\s.-]{8,30}/gi, 'los datos oficiales los proporcionará un asesor por WhatsApp')
                                 .replace(/03442-?\d{5,8}/g, '')
                                 .replace(/0800-?\d+/g, '');

        // Responder inmediatamente al usuario para máxima velocidad
        res.json({
            success: true,
            cliente_id: clienteId,
            respuesta_sugerida_ia: respuestaIA,
            choices: [{ message: { content: respuestaIA } }]
        });

        // Guardar respuesta del Bot en segundo plano para el CRM de forma segura
        if (clienteId) {
            (async () => {
                try {
                    await supabase.from('mensajes_chat').insert([{ cliente_id: clienteId, emisor: 'bot', texto: respuestaIA }]);
                } catch (e) {
                    console.error('[BOT MSG INSERT ERROR]', e.message);
                }
            })();
        }

    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Obtener lista de conversaciones para el CRM (incluyendo web y whatsapp)
app.get('/api/crm/chat/conversaciones', requireCrmAuth, async (req, res) => {
    try {
        // 1. Obtener los últimos mensajes de chat (limit alto para cubrir todos los clientes)
        const { data: lastMessages } = await supabase
            .from('mensajes_chat')
            .select('cliente_id, texto, emisor, creado_el')
            .order('creado_el', { ascending: false })
            .limit(2000);

        // Mapear último mensaje y detectar bot_pausado por cliente en memoria
        const lastMsgMap = new Map();
        const botPausadoMap = new Map();
        (lastMessages || []).forEach(m => {
            if (!lastMsgMap.has(m.cliente_id)) {
                lastMsgMap.set(m.cliente_id, m);
            }
            // Detectar bot_pausado: buscar marcadores en los mensajes recientes de cada cliente
            if (!botPausadoMap.has(m.cliente_id)) {
                if (m.texto && m.texto.includes('[BOT REANUDADO]')) {
                    botPausadoMap.set(m.cliente_id, false);
                } else if (m.texto && m.texto.includes('[BOT PAUSADO]')) {
                    botPausadoMap.set(m.cliente_id, true);
                } else if (m.emisor === 'vendedor') {
                    botPausadoMap.set(m.cliente_id, true);
                }
            }
        });

        // Si no hay mensajes de chat registrados, devolver lista vacía
        if (lastMsgMap.size === 0) {
            return res.json({ success: true, conversaciones: [] });
        }

        // 2. Obtener únicamente los clientes que TIENEN mensajes de chat registrados
        const activeClientIds = Array.from(lastMsgMap.keys());
        const { data: clientes, error } = await supabase
            .from('clientes')
            .select('id, razon_social, whatsapp, contacto_nombre, creado_el')
            .in('id', activeClientIds);

        if (error) throw error;

        const conversacionesFormatted = (clientes || []).map(c => {
            const lastM = lastMsgMap.get(c.id);
            return {
                ...c,
                bot_pausado: botPausadoMap.get(c.id) || false,
                ultimo_mensaje_el: lastM ? lastM.creado_el : c.creado_el,
                ultimo_texto: lastM ? lastM.texto : ''
            };
        });

        conversacionesFormatted.sort((a, b) => new Date(b.ultimo_mensaje_el) - new Date(a.ultimo_mensaje_el));

        res.json({ success: true, conversaciones: conversacionesFormatted });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Actualizar Datos de Lead / Cliente desde el CRM (con soporte para fusión automática si el teléfono ya existe)
app.post('/api/crm/clientes/actualizar', requireCrmAuth, async (req, res) => {
    try {
        const { cliente_id, razon_social, whatsapp, dni_cuit, tipo_envio, direccion, localidad, provincia, notas } = req.body;
        if (!cliente_id) return res.status(400).json({ error: 'ID de cliente requerido' });

        const cleanWhatsapp = whatsapp ? String(whatsapp).replace(/[^\d+]/g, '').trim().substring(0, 20) : '';

        // 1. Si se especificó un WhatsApp real (no temporal), verificar si ya pertenece a otro cliente registrado
        let targetClientId = cliente_id;
        let merged = false;

        if (cleanWhatsapp && !cleanWhatsapp.startsWith('Web_')) {
            const { data: existingClient } = await supabase
                .from('clientes')
                .select('id, razon_social, whatsapp')
                .eq('whatsapp', cleanWhatsapp)
                .neq('id', cliente_id)
                .maybeSingle();

            if (existingClient) {
                targetClientId = existingClient.id;
                merged = true;

                // Reasignar mensajes de chat del lead temporal al cliente definitivo
                await supabase
                    .from('mensajes_chat')
                    .update({ cliente_id: targetClientId })
                    .eq('cliente_id', cliente_id);

                // Reasignar pedidos si hubiera
                await supabase
                    .from('pedidos')
                    .update({ cliente_id: targetClientId })
                    .eq('cliente_id', cliente_id);

                // Eliminar el lead temporal huérfano para evitar duplicados en la base
                await supabase
                    .from('clientes')
                    .delete()
                    .eq('id', cliente_id);
            }
        }

        const updatePayload = {};
        if (razon_social) updatePayload.razon_social = String(razon_social).trim();
        if (cleanWhatsapp) updatePayload.whatsapp = cleanWhatsapp;
        if (dni_cuit) updatePayload.cuit = String(dni_cuit).trim().substring(0, 30);
        if (provincia) updatePayload.provincia = String(provincia).trim();

        let locStr = '';
        if (direccion) locStr += String(direccion).trim();
        if (localidad) locStr += (locStr ? `, ${String(localidad).trim()}` : String(localidad).trim());
        if (locStr) updatePayload.localidad = locStr;

        let contactoStr = '';
        if (dni_cuit) contactoStr += `DNI: ${dni_cuit}`;
        if (tipo_envio) contactoStr += (contactoStr ? ` | Envío: ${tipo_envio}` : `Envío: ${tipo_envio}`);
        if (notas) contactoStr += (contactoStr ? ` | ${notas}` : notas);
        if (contactoStr) updatePayload.contacto_nombre = contactoStr.substring(0, 150);

        const { data, error } = await supabase
            .from('clientes')
            .update(updatePayload)
            .eq('id', targetClientId)
            .select()
            .single();

        if (error) throw error;

        res.json({
            success: true,
            merged: merged,
            nuevo_id: targetClientId,
            mensaje: merged ? '✅ Lead vinculado con cliente existente y datos actualizados con éxito.' : '✅ Datos del cliente y envío actualizados correctamente.',
            cliente: data
        });
    } catch (err) {
        console.error('[CLIENTES ACTUALIZAR ERROR]:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Crear Nuevo Cliente / Lead Directo (desde WhatsApp, Local o CRM)
app.post('/api/crm/clientes/crear', requireCrmAuth, async (req, res) => {
    try {
        const { razon_social, whatsapp, dni_cuit, tipo_envio, direccion, localidad, provincia, notas, tipo_cliente, vendedor } = req.body;
        
        const cleanWhatsapp = whatsapp ? String(whatsapp).replace(/[^\d+]/g, '').trim().substring(0, 20) : '';
        const clientName = (razon_social && String(razon_social).trim()) || (cleanWhatsapp ? `Cliente (${cleanWhatsapp})` : 'Nuevo Cliente CRM');

        // 1. Si se ingresó WhatsApp, verificar si ya existe un cliente registrado
        if (cleanWhatsapp && !cleanWhatsapp.startsWith('Web_')) {
            const { data: existingClient } = await supabase
                .from('clientes')
                .select('id, razon_social, whatsapp, cuit, localidad, provincia, contacto_nombre')
                .eq('whatsapp', cleanWhatsapp)
                .maybeSingle();

            if (existingClient) {
                return res.json({
                    success: true,
                    already_exists: true,
                    cliente_id: existingClient.id,
                    mensaje: `El cliente con WhatsApp ${cleanWhatsapp} ya existe (${existingClient.razon_social}). Se abrió su perfil.`,
                    cliente: existingClient
                });
            }
        }

        let locStr = '';
        if (direccion) locStr += String(direccion).trim();
        if (localidad) locStr += (locStr ? `, ${String(localidad).trim()}` : String(localidad).trim());

        let contactoStr = '';
        if (dni_cuit) contactoStr += `DNI: ${dni_cuit}`;
        if (tipo_envio) contactoStr += (contactoStr ? ` | Envío: ${tipo_envio}` : `Envío: ${tipo_envio}`);
        if (notas) contactoStr += (contactoStr ? ` | ${notas}` : notas);

        const insertPayload = {
            razon_social: clientName,
            whatsapp: cleanWhatsapp || `cli_${Date.now().toString(36)}`,
            cuit: dni_cuit ? String(dni_cuit).trim().substring(0, 30) : null,
            provincia: provincia ? String(provincia).trim() : 'Entre Ríos',
            localidad: locStr || null,
            contacto_nombre: contactoStr ? contactoStr.substring(0, 150) : clientName,
            tipo_cliente: tipo_cliente || 'Mayorista',
            estado_lead: vendedor ? `Vendedor: ${vendedor}` : 'Cliente Directo'
        };

        const { data: newClient, error } = await supabase
            .from('clientes')
            .insert([insertPayload])
            .select()
            .single();

        if (error) throw error;

        // Crear mensaje inicial en el historial para que aparezca de inmediato en la columna de Chat en Vivo
        if (newClient && newClient.id) {
            const inicialText = notas ? `[Cliente Creado en CRM]: ${notas}` : `[Cliente Creado en CRM / WhatsApp Directo]`;
            try {
                await supabase.from('mensajes_chat').insert([{
                    cliente_id: newClient.id,
                    emisor: 'vendedor',
                    texto: inicialText
                }]);
            } catch(e) {}
        }

        res.json({
            success: true,
            cliente_id: newClient.id,
            mensaje: '✅ Cliente creado exitosamente en el CRM.',
            cliente: newClient
        });
    } catch (err) {
        console.error('[CLIENTES CREAR ERROR]:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Auto-Extraer Datos de Cliente con IA desde Texto de WhatsApp / Notas
app.post('/api/crm/clientes/extraer-datos-ia', requireCrmAuth, async (req, res) => {
    try {
        const { texto } = req.body;
        if (!texto || typeof texto !== 'string') {
            return res.status(400).json({ error: 'Texto requerido' });
        }

        const raw = texto.trim();
        const extracted = {
            nombre: '',
            whatsapp: '',
            dni_cuit: '',
            direccion: '',
            localidad: '',
            provincia: 'Entre Ríos',
            tipo_envio: '',
            notas: ''
        };

        // 1. Extracción de WhatsApp / Teléfono
        const telMatch = raw.match(/(?:\+?54\s*9?)?\s*(?:3442|343|345|3446|3447|3444|11|221|341|351|\d{2,4})[\s.-]*\d{3,4}[\s.-]*\d{3,4}/) || raw.match(/\b(?:\+?54)?\d{9,13}\b/);
        if (telMatch) {
            let t = telMatch[0].replace(/[^\d+]/g, '');
            if (!t.startsWith('+54') && !t.startsWith('54') && t.length >= 10) {
                t = '+549' + t;
            } else if (!t.startsWith('+') && t.length >= 10) {
                t = '+' + t;
            }
            extracted.whatsapp = t;
        }

        // 2. Extracción de DNI / CUIT
        const dniMatch = raw.match(/\b(?:\d{2}\.?\d{3}\.?\d{3}|\d{2}-\d{8}-\d{1}|\d{11})\b/);
        if (dniMatch) {
            extracted.dni_cuit = dniMatch[0].replace(/[\.-]/g, '');
        }

        // 3. Extracción de Dirección
        const dirMatch = raw.match(/(?:calle|av\.?|avenida|bv\.?|bulevar|ruta|pje\.?|pasaje)?\s*([A-Za-zÀ-ÿ0-9\s]+?)\s+(?:n[°º]?\s*|\#\s*)?(\d{1,5})\b/i);
        if (dirMatch && !dirMatch[1].toLowerCase().includes('precio') && !dirMatch[1].toLowerCase().includes('litro') && !dirMatch[1].toLowerCase().includes('jabon')) {
            extracted.direccion = `${dirMatch[1].trim()} ${dirMatch[2]}`.trim();
        }

        // 4. Extracción de Localidad
        const locRegex = /(?:en|de|localidad|ciudad|cp)\s+([A-Za-zÀ-ÿ\s]{3,30})/i;
        const locMatch = raw.match(locRegex);
        if (locMatch) {
            const candidateLoc = locMatch[1].trim();
            if (!['jabon', 'cloro', 'detergente', 'precio', 'envio', 'whatsapp', 'telefono', 'presupuesto'].includes(candidateLoc.toLowerCase())) {
                extracted.localidad = candidateLoc;
            }
        }

        // 5. Extracción de Nombre
        const nomRegex = /(?:nombre|me llamo|soy|sr\.?|sra\.?|cliente|razon social)\s*:?\s*([A-Za-zÀ-ÿ\s]{3,35})/i;
        const nomMatch = raw.match(nomRegex);
        if (nomMatch) {
            extracted.nombre = nomMatch[1].trim().split('\n')[0].replace(/[,\.]/g, '');
        } else {
            // Intentar con primera línea corta si parece nombre
            const firstLine = raw.split('\n')[0].trim();
            if (firstLine.length >= 4 && firstLine.length <= 30 && !/\d/.test(firstLine) && !firstLine.includes('$') && !firstLine.toLowerCase().includes('hola')) {
                extracted.nombre = firstLine;
            }
        }

        // 6. Extracción de Tipo de Envío
        const low = raw.toLowerCase();
        if (low.includes('retiro') || low.includes('retira') || low.includes('local') || low.includes('paso a buscar')) {
            extracted.tipo_envio = 'Retira en Local';
        } else if (low.includes('mostto') || (low.includes('entre rios') && !low.includes('concepcion'))) {
            extracted.tipo_envio = 'Entre Ríos (Mostto +5%)';
        } else if (low.includes('andreani') || low.includes('via cargo') || low.includes('resto del pais') || low.includes('encomienda')) {
            extracted.tipo_envio = 'Resto del País (Andreani / Vía Cargo)';
        } else if (low.includes('concepcion') || low.includes('domicilio')) {
            extracted.tipo_envio = 'Reparto Local (C. del Uruguay)';
        }

        // 7. Notas (resumen del texto)
        extracted.notas = raw.substring(0, 300);

        res.json({
            success: true,
            datos: extracted
        });
    } catch(err) {
        console.error('[EXTRAER DATOS IA ERROR]:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Promover Lead Web a Cliente Mayorista Oficial
app.post('/api/crm/clientes/promover-lead', requireCrmAuth, async (req, res) => {
    try {
        const { cliente_id, cuit, razon_social, vendedor, tipo_cliente, whatsapp } = req.body;
        if (!cliente_id) return res.status(400).json({ error: 'ID de cliente requerido' });

        const updatePayload = {
            razon_social: razon_social ? String(razon_social).trim() : 'Cliente Mayorista',
            contacto_nombre: razon_social ? String(razon_social).trim() : 'Cliente Mayorista',
            cuit: cuit ? String(cuit).trim() : '',
            tipo_cliente: tipo_cliente || 'Mayorista',
            estado_lead: (vendedor ? `Vendedor: ${vendedor}` : 'Cliente Confirmado').substring(0, 20)
        };

        if (whatsapp && !whatsapp.startsWith('Web_')) {
            updatePayload.whatsapp = whatsapp.replace(/[^\d+]/g, '').trim();
        }

        const { data, error } = await supabase.from('clientes').update(updatePayload).eq('id', cliente_id).select().single();
        if (error) throw error;

        res.json({ success: true, mensaje: '🎉 Lead promovido a Cliente Mayorista Oficial con éxito.', cliente: data });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Obtener mensajes de un chat específico (acepta UUID de cliente o session_id de la web)
app.get('/api/crm/chat/mensajes/:clienteId', requireCrmAuth, async (req, res) => {
    try {
        const { clienteId } = req.params;
        let targetUUID = clienteId;

        // Si clienteId es un session_id web o teléfono, resolver al UUID correspondiente en clientes
        const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clienteId);
        if (!isUUID) {
            // Probar con el sessionId completo (hasta 20 chars) para whatsapp,
            // y además con los primeros 13 chars para cuit (por retrocompatibilidad)
            const phoneForWhatsapp = sanitizePostgrestVal(clienteId.substring(0, 20));
            const phoneForCuit    = sanitizePostgrestVal(clienteId.substring(0, 13));
            const { data: cData } = await supabase
                .from('clientes')
                .select('id')
                .or(`whatsapp.eq.${phoneForWhatsapp},cuit.eq.${phoneForCuit}`)
                .limit(1);
            if (cData && cData.length > 0) {
                targetUUID = cData[0].id;
            } else if (clienteId.startsWith('Web_')) {
                // Si el whatsapp del lead ya fue actualizado con un teléfono real, buscar por session tag en contacto_nombre
                const { data: cByNotes } = await supabase
                    .from('clientes')
                    .select('id')
                    .ilike('contacto_nombre', `%[SESSION:${phoneForWhatsapp}]%`)
                    .order('creado_el', { ascending: false })
                    .limit(1);
                if (cByNotes && cByNotes.length > 0) {
                    targetUUID = cByNotes[0].id;
                }
            }
        }

        let mensajes = [];
        try {
            const { data: mData } = await supabase.from('mensajes_chat').select('*').eq('cliente_id', targetUUID).order('creado_el', { ascending: true });
            mensajes = mData || [];
        } catch (e) {}
        
        const { data: cliente } = await supabase.from('clientes').select('*').eq('id', targetUUID).single();
        const botPausado = await isBotPausado(targetUUID);
        res.json({ success: true, cliente: { ...cliente, bot_pausado: botPausado }, mensajes: mensajes });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Responder como Vendedor Humano e Interrumpir/Reanudar Bot
app.post('/api/crm/chat/enviar-mensaje-vendedor', requireCrmAuth, async (req, res) => {
    try {
        const { cliente_id, texto_mensaje, pausar_bot, nombre_vendedor } = req.body;
        if (!cliente_id) return res.status(400).json({ error: 'Cliente requerido' });

        let textToInsert = texto_mensaje || '';
        if (texto_mensaje === '[CAMBIO DE ESTADO BOT]') {
            textToInsert = pausar_bot ? '[BOT PAUSADO]' : '[BOT REANUDADO]';
        } else {
            // Prepend vendor name tag if provided
            const nameTag = nombre_vendedor ? `[VENDEDOR:${nombre_vendedor}]` : '';
            if (pausar_bot) {
                textToInsert = `${nameTag}${texto_mensaje}\n[BOT PAUSADO]`;
            } else {
                textToInsert = `${nameTag}${texto_mensaje}`;
            }
        }

        await supabase.from('mensajes_chat').insert([{ cliente_id: cliente_id, emisor: 'vendedor', texto: textToInsert }]);

        res.json({ success: true, mensaje: '✅ Mensaje registrado y estado del bot actualizado.' });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Helper para obtener TODOS los productos de dec_products paginando en rangos de 1000
// Supabase REST API limita cada consulta individual a 1000 filas como máximo
async function fetchAllProductsFromSupabase(fields = 'id, sku, name, price, stock, category, image_url, status, woocommerce_id, stock_status') {
    let allProducts = [];
    let page = 0;
    const pageSize = 1000;
    let hasMore = true;

    while (hasMore) {
        const from = page * pageSize;
        const to = from + pageSize - 1;

        const { data, error } = await supabase
            .from('dec_products')
            .select(fields)
            .neq('status', 'borrador')
            .not('sku', 'ilike', '%_ID%')
            .gt('price', 0)
            .order('name', { ascending: true })
            .range(from, to);

        if (error) throw error;

        if (data && data.length > 0) {
            allProducts = allProducts.concat(data);
            if (data.length < pageSize) {
                hasMore = false;
            } else {
                page++;
            }
        } else {
            hasMore = false;
        }
    }

    return allProducts;
}

// =========================================================================
// 2. ALERTAS DE INVENTARIO Y UMBRALES
// =========================================================================
app.get('/api/crm/alertas-stock', requireCrmAuth, async (req, res) => {
    try {
        const umbralMinimoDefault = parseInt(req.query.umbral || 20);
        const prods = await fetchAllProductsFromSupabase();

        const estructuraCategorias = {};
        CATEGORIAS_OFICIALES.forEach(cat => {
            estructuraCategorias[cat.key] = {
                key: cat.key,
                icon: cat.icon,
                total_alertas: 0,
                tiene_critico: false,
                tiene_bajo: false,
                productos: []
            };
        });

        (prods || []).forEach(p => {
            const stockActual = parseInt(p.stock || 0);
            const esCritico = stockActual === 0 || p.stock_status === 'outofstock';
            const esBajo = stockActual <= umbralMinimoDefault;

            if (esCritico || esBajo) {
                const nameUp = (p.name || '').toUpperCase();
                let catElegida = 'ESPECIALIDADES Y VARIOS';

                for (const catConfig of CATEGORIAS_OFICIALES) {
                    if (catConfig.terms.some(t => nameUp.includes(t))) {
                        catElegida = catConfig.key;
                        break;
                    }
                }

                const catObj = estructuraCategorias[catElegida];
                catObj.total_alertas++;
                if (esCritico) catObj.tiene_critico = true;
                if (esBajo) catObj.tiene_bajo = true;

                catObj.productos.push({
                    id: p.id,
                    woocommerce_id: p.woocommerce_id,
                    nombre: p.name,
                    precio: parseFloat(p.price || 0),
                    stock_actual: stockActual,
                    estado_stock: p.stock_status,
                    imagen_url: p.image_url || 'https://quimicadec.com/categorias/productosparadiluir.jpeg',
                    nivel_alerta: esCritico ? 'CRÍTICO (SIN STOCK)' : 'ADVERTENCIA (STOCK BAJO)'
                });
            }
        });

        res.json({
            success: true,
            umbral_aplicado: umbralMinimoDefault,
            categorias: estructuraCategorias
        });

    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.post('/api/crm/configurar-umbrales-ia', requireCrmAuth, async (req, res) => {
    try {
        const { instruccion_texto } = req.body;
        if (!instruccion_texto) return res.status(400).json({ error: 'Instrucción requerida' });

        const modelsToTry = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'groq/compound-mini', 'qwen/qwen3.6-27b'];
        let completion = null;
        for (const m of modelsToTry) {
            try {
                completion = await groq.chat.completions.create({
                    messages: [
                        {
                            role: "system",
                            content: `Analiza la instrucción para definir umbrales mínimos de stock. Devuelve JSON: {"umbral_general": 30, "mensaje_confirmacion": "Se estableció el límite mínimo de alerta en 30 unidades."}`
                        },
                        { role: "user", content: instruccion_texto }
                    ],
                    model: m,
                    response_format: { type: "json_object" },
                    temperature: 0.1
                });
                if (completion?.choices?.[0]?.message?.content) break;
            } catch (e) {
                console.warn(`[UMBRALES GROQ ${m} ERROR]:`, e.message);
            }
        }

        const parsed = JSON.parse(completion?.choices?.[0]?.message?.content || '{}');
        res.json({
            success: true,
            umbral: parsed.umbral_general || 20,
            mensaje: parsed.mensaje_confirmacion || `✅ Umbral mínimo actualizado a ${parsed.umbral_general || 20} unidades.`
        });

    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// =========================================================================
// 3. CARGA MASIVA EXCEL & KANBAN PAGO/STOCK
// =========================================================================
app.post('/api/crm/subir-excel-catalogo', requireCrmAuth, async (req, res) => {
    try {
        const { productos_csv } = req.body;
        if (!Array.isArray(productos_csv) || productos_csv.length === 0) {
            return res.status(400).json({ error: 'Lista de productos CSV/Excel vacía' });
        }

        let actualizados = 0;
        for (const item of productos_csv) {
            if (item.nombre && item.precio) {
                const precio = parseFloat(item.precio || 0);
                const stock = parseInt(item.stock || 50);

                const { data: prods } = await supabase
                    .from('dec_products')
                    .select('id')
                    .ilike('name', `%${item.nombre.split(' ')[0]}%`)
                    .limit(1);

                if (prods && prods.length > 0) {
                    await supabase
                        .from('dec_products')
                        .update({ price: precio, stock: stock, updated_at: new Date().toISOString() })
                        .eq('id', prods[0].id);
                    actualizados++;
                }
            }
        }

        res.json({
            success: true,
            mensaje: `🎉 ¡Éxito! Se actualizaron ${actualizados} productos masivamente en Supabase.`
        });

    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Helper de deducción de stock en bulk para evitar N+1 queries y acelerar respuesta
async function descontarStockPedidoBulk(pedido_id) {
    try {
        const { data: items } = await supabase.from('items_pedido').select('*').eq('pedido_id', pedido_id);
        if (!items || items.length === 0) return;

        const { data: prods } = await supabase.from('dec_products').select('id, name, stock').limit(1000);
        if (!prods || prods.length === 0) return;

        const updatePromises = [];
        for (const item of items) {
            const cant = parseInt(item.cantidad || 1);
            const rawName = (item.producto_nombre || '').toLowerCase().trim();
            const firstWord = rawName.split(' ')[0];

            const match = prods.find(p => p.name && (p.name.toLowerCase() === rawName || (firstWord && p.name.toLowerCase().includes(firstWord))));
            if (match) {
                const nuevoStock = Math.max(0, parseInt(match.stock || 0) - cant);
                updatePromises.push(
                    supabase.from('dec_products').update({
                        stock: nuevoStock,
                        stock_status: nuevoStock > 0 ? 'instock' : 'outofstock'
                    }).eq('id', match.id)
                );
            }
        }
        if (updatePromises.length > 0) {
            await Promise.all(updatePromises);
        }
    } catch (e) {
        console.error('Error en descontarStockPedidoBulk:', e);
    }
}

app.post('/api/crm/confirmar-pago-descontar-stock', requireCrmAuth, async (req, res) => {
    try {
        const { pedido_id } = req.body;
        if (!pedido_id) return res.status(400).json({ error: 'ID de pedido requerido' });

        await descontarStockPedidoBulk(pedido_id);
        await supabase.from('pedidos').update({ estado: 'Pagado' }).eq('id', pedido_id);

        res.json({ success: true, mensaje: `✅ Pago confirmado y stock descontado.` });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Endpoint para cambiar de estado un pedido en el embudo (con truncamiento y bulk stock)
app.post('/api/crm/pedidos/cambiar-estado', requireCrmAuth, async (req, res) => {
    try {
        const { pedido_id, nuevo_estado } = req.body;
        if (!pedido_id || !nuevo_estado) return res.status(400).json({ error: 'pedido_id y nuevo_estado son requeridos' });

        // Normalizar string a DB VARCHAR(20)
        let estadoNormalizado = String(nuevo_estado).trim();
        if (estadoNormalizado.includes('Despachado') || estadoNormalizado.includes('Entregado')) {
            estadoNormalizado = 'Despachado';
        }
        estadoNormalizado = estadoNormalizado.substring(0, 20);

        // Obtener estado actual antes de actualizar
        const { data: actual } = await supabase.from('pedidos').select('estado').eq('id', pedido_id).single();
        const estadoAnterior = actual ? actual.estado : '';

        // Si pasa a Pagado y no estaba en Pagado antes, descontar stock en bulk
        if (estadoNormalizado === 'Pagado' && estadoAnterior !== 'Pagado') {
            await descontarStockPedidoBulk(pedido_id);
        }

        const { data, error } = await supabase.from('pedidos')
            .update({ estado: estadoNormalizado })
            .eq('id', pedido_id)
            .select()
            .single();

        if (error) throw error;
        res.json({ success: true, mensaje: `✅ Pedido movido a ${estadoNormalizado} correctamente.`, pedido: data });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Endpoint para crear un Presupuesto / Pedido desde la Ficha de Chat o el Embudo
app.post('/api/crm/pedidos/crear-presupuesto', requireCrmAuth, async (req, res) => {
    try {
        const { cliente_id, items, observaciones, origen, tipo_envio, monto_total_final } = req.body;
        if (!cliente_id) return res.status(400).json({ error: 'cliente_id es requerido' });

        const itemsList = Array.isArray(items) ? items : [];
        let subtotalItems = 0;
        itemsList.forEach(it => {
            const cant = parseFloat(it.cantidad || 1);
            const precio = parseFloat(it.precio_unitario || 0);
            subtotalItems += (cant * precio);
        });

        // Calcular el monto total incluyendo el 5% de recargo si es para Entre Ríos (Mostto)
        let montoTotal = subtotalItems;
        const tipoEnvioStr = String(tipo_envio || '').trim();
        const esEntreRiosMostto = tipoEnvioStr.includes('Entre Ríos') || tipoEnvioStr.includes('Mostto');

        if (monto_total_final && parseFloat(monto_total_final) > 0) {
            montoTotal = parseFloat(monto_total_final);
        } else if (esEntreRiosMostto) {
            montoTotal = subtotalItems * 1.05;
        }

        const origenBase = String(origen || 'CRM').trim();
        // IMPORTANTE: La columna 'origen' en la tabla 'pedidos' es VARCHAR(50) en PostgreSQL. Truncar estrictamente a 50 chars.
        const origenFormatted = (origenBase + (observaciones ? ` | Nota: ${observaciones}` : '')).substring(0, 50);

        const pedidoPayload = {
            cliente_id: cliente_id,
            origen: origenFormatted,
            monto_total: parseFloat(montoTotal.toFixed(2)),
            estado: 'Presupuesto'
        };

        const { data: orderData, error: orderErr } = await supabase
            .from('pedidos')
            .insert([pedidoPayload])
            .select()
            .single();

        if (orderErr) throw orderErr;

        // Insertar items_pedido si existen (omitiendo subtotal porque es una columna GENERADA en PostgreSQL)
        if (itemsList.length > 0) {
            const itemsPayload = itemsList.map((it, idx) => {
                let varTam = it.variacion_tamano ? String(it.variacion_tamano) : null;
                // Guardar la observación completa y método de envío en el primer ítem
                if (idx === 0) {
                    let noteParts = [];
                    if (tipoEnvioStr) noteParts.push(`Envío: ${tipoEnvioStr}`);
                    if (observaciones) noteParts.push(`Nota: ${observaciones}`);
                    if (noteParts.length > 0) varTam = noteParts.join(' | ').substring(0, 250);
                }

                return {
                    pedido_id: orderData.id,
                    sku: it.sku ? String(it.sku).substring(0, 50) : null,
                    producto_nombre: String(it.producto_nombre || 'Producto sin nombre').substring(0, 150),
                    variacion_tamano: varTam,
                    cantidad: parseInt(it.cantidad || 1),
                    precio_unitario: parseFloat(it.precio_unitario || 0)
                };
            });

            const { error: itemsErr } = await supabase.from('items_pedido').insert(itemsPayload);
            if (itemsErr) console.error('Error insertando items_pedido:', itemsErr);
        }

        // Traer pedido completo con relaciones
        const { data: fullOrder } = await supabase
            .from('pedidos')
            .select('*, clientes(razon_social, whatsapp), items_pedido(*)')
            .eq('id', orderData.id)
            .single();

        res.json({
            success: true,
            mensaje: '🎉 ¡Presupuesto creado con éxito y cargado al embudo!',
            pedido: fullOrder || orderData
        });
    } catch (err) {
        console.error('[CREAR PRESUPUESTO ERROR]:', err.message);
        res.status(500).json({ error: err.message });
    }
});


// Endpoint para editar / corregir pedidos existentes (agregar/quitar items, cambiar cantidades, precios, envío)
app.post('/api/crm/pedidos/editar-pedido', requireCrmAuth, async (req, res) => {
    try {
        const { pedido_id, cliente_id, items, observaciones, origen, tipo_envio, monto_total_final } = req.body;
        if (!pedido_id) {
            return res.status(400).json({ error: 'Falta el ID del pedido a editar' });
        }

        const itemsList = Array.isArray(items) ? items : [];
        let calculatedTotal = 0;
        itemsList.forEach(it => {
            const cant = parseInt(it.cantidad || 1);
            const pu = parseFloat(it.precio_unitario || 0);
            calculatedTotal += (cant * pu);
        });

        const tipoEnvioStr = tipo_envio || '';
        let finalTotal = monto_total_final ? parseFloat(monto_total_final) : calculatedTotal;
        if (!monto_total_final && (tipoEnvioStr.includes('Entre Ríos') || tipoEnvioStr.includes('Mostto'))) {
            finalTotal = calculatedTotal * 1.05;
        }

        let origenFormatted = origen || 'CRM Directo';
        if (tipoEnvioStr && !origenFormatted.includes('Envío:')) origenFormatted += ` | Envío: ${tipoEnvioStr}`;
        if (observaciones && !origenFormatted.includes('Nota:')) origenFormatted += ` | Nota: ${observaciones}`;
        origenFormatted = String(origenFormatted).substring(0, 50);

        // 1. Actualizar tabla pedidos (monto, cliente, origen)
        const { data: updatedOrder, error: orderErr } = await supabase
            .from('pedidos')
            .update({
                cliente_id: cliente_id,
                origen: origenFormatted,
                monto_total: parseFloat(finalTotal.toFixed(2))
            })
            .eq('id', pedido_id)
            .select()
            .single();

        if (orderErr) throw orderErr;

        // 2. Reemplazar items_pedido: eliminar anteriores y reinsertar actualizados
        await supabase.from('items_pedido').delete().eq('pedido_id', pedido_id);

        if (itemsList.length > 0) {
            const itemsPayload = itemsList.map((it, idx) => {
                let varTam = it.variacion_tamano ? String(it.variacion_tamano) : null;
                if (idx === 0) {
                    let noteParts = [];
                    if (tipoEnvioStr) noteParts.push(`Envío: ${tipoEnvioStr}`);
                    if (observaciones) noteParts.push(`Nota: ${observaciones}`);
                    if (noteParts.length > 0) varTam = noteParts.join(' | ').substring(0, 250);
                }

                return {
                    pedido_id: pedido_id,
                    sku: it.sku ? String(it.sku).substring(0, 50) : null,
                    producto_nombre: String(it.producto_nombre || 'Producto sin nombre').substring(0, 150),
                    variacion_tamano: varTam,
                    cantidad: parseInt(it.cantidad || 1),
                    precio_unitario: parseFloat(it.precio_unitario || 0)
                };
            });

            const { error: itemsErr } = await supabase.from('items_pedido').insert(itemsPayload);
            if (itemsErr) console.error('Error reinsertando items_pedido:', itemsErr);
        }

        // Traer pedido completo con relaciones
        const { data: fullOrder } = await supabase
            .from('pedidos')
            .select('*, clientes(razon_social, whatsapp), items_pedido(*)')
            .eq('id', pedido_id)
            .single();

        res.json({
            success: true,
            mensaje: '✅ ¡Pedido corregido y actualizado con éxito!',
            pedido: fullOrder || updatedOrder
        });
    } catch (err) {
        console.error('[EDITAR PEDIDO ERROR]:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Webhook para recibir pedidos en tiempo real desde el Carrito de WooCommerce (quimicadec.com)
app.all(['/api/crm/webhooks/woocommerce-order', '/api/webhooks/woocommerce-order', '/webhook/woocommerce-order'], async (req, res) => {
    try {
        // Si es un PING, GET o HEAD de verificación de WooCommerce al guardar el webhook
        if (req.method === 'GET' || req.method === 'HEAD' || !req.body || Object.keys(req.body).length === 0 || req.body.webhook_id) {
            console.log('[WOOCOMMERCE WEBHOOK PING] Verificación de webhook recibida con éxito.');
            return res.status(200).json({ success: true, message: 'Webhook de WooCommerce verificado correctamente en CRM DEC.' });
        }

        const payload = req.body || {};
        console.log('[WOOCOMMERCE WEBHOOK] Evento de pedido recibido ID:', payload.id || 'Nuevo evento');

        const wcOrderId = payload.id;
        if (!wcOrderId) {
            return res.status(200).json({ success: true, message: 'Ping de prueba recibido correctamente' });
        }

        // Datos de facturación y envío del cliente
        const billing = payload.billing || {};
        const shipping = payload.shipping || {};

        const nombre = `${billing.first_name || ''} ${billing.last_name || ''}`.trim() || 'Cliente Web WooCommerce';
        let rawPhone = billing.phone || shipping.phone || '';
        let digits = String(rawPhone).replace(/\D/g, '');
        let cleanPhone = '';

        if (digits.startsWith('54954')) digits = '549' + digits.substring(5);
        else if (digits.startsWith('5454')) digits = '549' + digits.substring(4);
        else if (digits.startsWith('549')) { cleanPhone = digits; }
        else if (digits.startsWith('54')) cleanPhone = '549' + digits.substring(2);
        else if (digits.startsWith('0')) cleanPhone = '549' + digits.substring(1);
        else if (digits.length >= 10) cleanPhone = '549' + digits;
        else cleanPhone = digits;

        if (!cleanPhone || cleanPhone.length < 6) {
            cleanPhone = `Web_${wcOrderId}`;
        }

        const direccion = (shipping.address_1 || billing.address_1 || '').trim();
        const localidad = (shipping.city || billing.city || '').trim();
        const provincia = (shipping.state || billing.state || 'Entre Ríos').trim();

        // Determinar método de envío seleccionado en la web
        const shippingLines = payload.shipping_lines || [];
        let methodTitle = shippingLines.length > 0 ? (shippingLines[0].method_title || '') : '';
        let tipoEnvio = 'Retira en Local';

        if (methodTitle.toLowerCase().includes('mostto') || provincia.toLowerCase().includes('entre') || localidad.toLowerCase().includes('paraná')) {
            tipoEnvio = 'Entre Ríos (Mostto +5%)';
        } else if (methodTitle.toLowerCase().includes('vía cargo') || methodTitle.toLowerCase().includes('andreani') || (localidad && !localidad.toLowerCase().includes('concepción'))) {
            tipoEnvio = 'Resto del País (Andreani / Vía Cargo)';
        } else if (methodTitle.toLowerCase().includes('local')) {
            tipoEnvio = 'Envío Local (C. del Uruguay)';
        }

        const contactoStr = `DNI: Web | Envío: ${tipoEnvio}`;
        const locStr = direccion ? (localidad ? `${direccion}, ${localidad}` : direccion) : localidad;

        // Buscar o registrar cliente en Supabase
        let clienteId = null;
        const safePhone = sanitizePostgrestVal(cleanPhone);
        const safeNombre = sanitizePostgrestVal(nombre);
        const { data: existingClient } = await supabase
            .from('clientes')
            .select('id, localidad, provincia')
            .or(`whatsapp.eq.${safePhone},razon_social.ilike.%${safeNombre}%`)
            .limit(1);

        if (existingClient && existingClient.length > 0) {
            clienteId = existingClient[0].id;
            await supabase.from('clientes').update({
                razon_social: nombre,
                provincia: provincia || 'Entre Ríos',
                localidad: locStr || existingClient[0].localidad,
                contacto_nombre: contactoStr
            }).eq('id', clienteId);
        } else {
            const { data: newClient, error: clientErr } = await supabase.from('clientes').insert([{
                razon_social: nombre,
                whatsapp: cleanPhone,
                email: billing.email || null,
                provincia: provincia || 'Entre Ríos',
                localidad: locStr,
                contacto_nombre: contactoStr,
                estado_lead: 'Web WooCommerce'
            }]).select().single();

            if (!clientErr && newClient) {
                clienteId = newClient.id;
            }
        }

        if (!clienteId) {
            return res.status(500).json({ error: 'No se pudo generar el registro de cliente' });
        }

        // Monto Total
        const montoTotal = parseFloat(payload.total || 0);

                // Verificar si la orden de WooCommerce ya existe para no duplicar pedidos
        const { data: existingOrder } = await supabase
            .from('pedidos')
            .select('id')
            .eq('woocommerce_order_id', String(wcOrderId))
            .limit(1);

        let finalOrderId = null;

        if (existingOrder && existingOrder.length > 0) {
            finalOrderId = existingOrder[0].id;
            console.log(`[WOOCOMMERCE WEBHOOK] Actualizando pedido existente #${wcOrderId} (ID: ${finalOrderId})`);
            await supabase.from('pedidos').update({
                cliente_id: clienteId,
                origen: `WooCommerce Web #${wcOrderId} | Envío: ${tipoEnvio}`.substring(0, 50),
                monto_total: montoTotal
            }).eq('id', finalOrderId);

            // Eliminar items anteriores para evitar duplicidad
            await supabase.from('items_pedido').delete().eq('pedido_id', finalOrderId);
        } else {
            console.log(`[WOOCOMMERCE WEBHOOK] Creando nuevo pedido #${wcOrderId}`);
            const { data: newOrder, error: orderErr } = await supabase
                .from('pedidos')
                .insert([{
                    cliente_id: clienteId,
                    woocommerce_order_id: String(wcOrderId),
                    origen: `WooCommerce Web #${wcOrderId} | Envío: ${tipoEnvio}`.substring(0, 50),
                    monto_total: montoTotal,
                    estado: 'Presupuesto'
                }])
                .select()
                .single();

            if (orderErr) throw orderErr;
            finalOrderId = newOrder.id;
        }

        // Insertar items del pedido
        const lineItems = payload.line_items || [];
        if (lineItems.length > 0) {
            const itemsPayload = lineItems.map((it, idx) => ({
                pedido_id: finalOrderId,
                sku: it.sku ? String(it.sku).substring(0, 50) : null,
                producto_nombre: String(it.name || it.producto_nombre || 'Producto Web').substring(0, 150),
                variacion_tamano: idx === 0 ? `Pedido Web WooCommerce #${wcOrderId} | Envío: ${tipoEnvio}`.substring(0, 250) : null,
                cantidad: parseInt(it.quantity || 1),
                precio_unitario: parseFloat(it.price || (parseFloat(it.total || 0) / parseFloat(it.quantity || 1)))
            }));

            await supabase.from('items_pedido').insert(itemsPayload);
        }

        console.log(`[WOOCOMMERCE WEBHOOK] ✅ Pedido #${wcOrderId} de ${nombre} registrado en CRM por $${montoTotal}`);

        res.json({
            success: true,
            message: `🎉 Pedido #${wcOrderId} sincronizado exitosamente con el CRM DEC`,
            pedido_id: orderData.id
        });

    } catch (err) {
        console.error('[WOOCOMMERCE WEBHOOK ERROR]:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Endpoint para obtener catálogo simple de productos para el modal de presupuestos
app.get('/api/crm/productos-list', requireCrmAuth, async (req, res) => {
    try {
        const data = await fetchAllProductsFromSupabase('id, sku, name, price, stock, category, image_url');
        res.json({ success: true, count: data.length, productos: data });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Endpoint de IA para Analizar Texto de Chat / Notas y Extraer Productos / Cantidades / Precios automáticamente
app.post('/api/crm/parse-presupuesto-texto-ia', requireCrmAuth, async (req, res) => {
    try {
        const { texto } = req.body;
        if (!texto || typeof texto !== 'string' || !texto.trim()) {
            return res.status(400).json({ error: 'Texto no proporcionado' });
        }

        const modelsToTry = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'groq/compound-mini', 'qwen/qwen3.6-27b'];
        let completion = null;
        for (const m of modelsToTry) {
            try {
                completion = await groq.chat.completions.create({
                    messages: [
                        {
                            role: "system",
                            content: `Sos un extractor de items de pedido para un CRM comercial de productos químicos y sahumerios.
Analizá el texto recibido y extraé CADA producto mencionado con su cantidad y precio unitario si está especificado.
Ignorá totales generales, nombres de clientes o mensajes introductorios.

Respondé ÚNICAMENTE con JSON válido en este formato:
{
  "items": [
    {
      "nombre": "Nombre del producto limpio (ej: Sahumerio Prana Gardenia, Jabón Skip 5L, Lavandina)",
      "cantidad": 40,
      "precio_unitario": 1002.78
    }
  ]
}`
                        },
                        { role: "user", content: texto.trim() }
                    ],
                    model: m,
                    response_format: { type: "json_object" },
                    temperature: 0.05
                });
                if (completion?.choices?.[0]?.message?.content) break;
            } catch (e) {
                console.warn(`[PARSE PRESUPUESTO GROQ ${m} ERROR]:`, e.message);
            }
        }

        const result = JSON.parse(completion?.choices?.[0]?.message?.content || '{}');
        res.json({
            success: true,
            items: result.items || []
        });
    } catch (err) {
        console.error('[PARSE PRESUPUESTO IA ERROR]:', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/crm/clientes', requireCrmAuth, async (req, res) => {
    try {
        const { data, error } = await supabase.from('clientes').select('id, razon_social, contacto_nombre, whatsapp, cuit, email, localidad, tipo_cliente, estado_lead, total_comprado, creado_el').limit(2000);
        if (error) throw error;
        res.json({ success: true, count: data.length, clientes: data });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Importación Masiva de Clientes desde Excel / CSV (Ultrarrápida por Lote)
app.post('/api/crm/clientes/importar-lote', requireCrmAuth, async (req, res) => {
    try {
        const { clientes } = req.body;
        if (!Array.isArray(clientes) || clientes.length === 0) {
            return res.status(400).json({ error: 'Se requiere una lista de clientes no vacía' });
        }

        const payloadMap = new Map();

        clientes.forEach((item, index) => {
            const nombre = item.Nombre || item.nombre || item.razon_social || item.contacto_nombre || 'Cliente Sin Nombre';
            const cuitVal = item['ID (DNI/CUIT)'] || item.cuit || item.dni_cuit || item.dni || '';
            const rawPhone = item.Telefonos || item.telefonos || item.whatsapp || item.telefono || '';
            const direccion = item.Dirección || item.direccion || item.localidad || '';
            const email = item['Correo Electrónico'] || item.email || '';
            const listaPrecios = item['Listas de precios'] || item.lista_precios || 'Ninguno';
            const vendedor = item.Vendedor || item.vendedor || '';

            let waLimpio = String(rawPhone).replace(/[^\d]/g, '').trim().substring(0, 20);
            if (!waLimpio) {
                waLimpio = cuitVal ? `CUIT_${String(cuitVal).trim().substring(0, 15)}` : `CLI_${index}_${Date.now()}`;
                waLimpio = waLimpio.substring(0, 20);
            }

            const estadoStr = vendedor ? `Vendedor: ${vendedor}` : 'Cliente Importado';

            const clientPayload = {
                razon_social: String(nombre).trim(),
                contacto_nombre: String(nombre).trim(),
                whatsapp: waLimpio,
                cuit: String(cuitVal).trim().substring(0, 20),
                email: String(email).trim() || null,
                localidad: String(direccion).substring(0, 250),
                tipo_cliente: String(listaPrecios).trim().substring(0, 20) || 'Mayorista',
                estado_lead: String(estadoStr).trim().substring(0, 20)
            };

            payloadMap.set(waLimpio, clientPayload);
        });

        const batchArray = Array.from(payloadMap.values());

        // Inserción / Actualización por Lote en una sola consulta HTTP en Supabase
        const { data, error } = await supabase
            .from('clientes')
            .upsert(batchArray, { onConflict: 'whatsapp' })
            .select();

        if (error) throw error;

        const countProcesados = batchArray.length;
        res.json({
            success: true,
            mensaje: `🎉 ¡Carga masiva completada con éxito! Se procesaron e importaron ${countProcesados} clientes en la base de datos oficial.`,
            total: clientes.length,
            procesados: countProcesados
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Obtener lista de pedidos con soporte opcional de filtro por cliente_id
app.get('/api/crm/pedidos', requireCrmAuth, async (req, res) => {
    try {
        const { cliente_id } = req.query;
        let query = supabase.from('pedidos').select('*, clientes(id, razon_social, whatsapp, cuit, contacto_nombre, localidad, provincia), items_pedido(*)').order('creado_el', { ascending: false }).limit(2000);
        if (cliente_id) {
            query = query.eq('cliente_id', cliente_id);
        }
        const { data, error } = await query;
        if (error) throw error;
        res.json({ success: true, count: data.length, pedidos: data });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.get('/api/crm/alertas-seguimiento', requireCrmAuth, async (req, res) => {
    try {
        const firstDayOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString();
        const { data: clientes } = await supabase.from('clientes').select('id, razon_social, contacto_nombre, whatsapp').order('razon_social', { ascending: true }).limit(2000);
        const { data: pedidosMes } = await supabase.from('pedidos').select('cliente_id, monto_total').gte('creado_el', firstDayOfMonth);

        const consumos = {};
        (pedidosMes || []).forEach(p => { consumos[p.cliente_id] = (consumos[p.cliente_id] || 0) + parseFloat(p.monto_total || 0); });

        const alertas = (clientes || []).map(c => {
            const consumido = consumos[c.id] || 0;
            const falta = Math.max(0, 80000 - consumido);
            const cumple = consumido >= 80000;
            const msg = cumple ? `¡Hola ${c.razon_social}! Muchas gracias por tu compra. Ya alcanzaste el mínimo mayorista ($${consumido}).` : `¡Hola ${c.razon_social}! Llevás $${consumido} este mes. Te faltan $${falta} para mantener el beneficio mayorista. ¿Te armamos un pedido?`;
            return {
                cliente_id: c.id,
                razon_social: c.razon_social || c.contacto_nombre,
                whatsapp: c.whatsapp,
                consumido_mes: consumido,
                falta_para_80k: falta,
                cumple_minimo_80k: cumple,
                porcentaje_cumplido: Math.min(100, Math.round((consumido / 80000) * 100)),
                mensaje_whatsapp_sugerido: encodeURIComponent(msg)
            };
        });

        res.json({ success: true, mes_actual: new Date().toLocaleString('es-AR', { month: 'long', year: 'numeric' }), alertas: alertas });
    } catch (err) { console.error('[CRM API 500]:', err.message); res.status(500).json({ error: 'Error interno del servidor' }); }
});

// =========================================================================
// Endpoint de depuración y borrado directo de productos obsoletos en Supabase
app.get('/api/products/debug-search', requireCrmAuth, requireDirector, async (req, res) => {
    try {
        const { data: allProds } = await supabase
            .from('dec_products')
            .select('id, name, sku, price, status')
            .or('name.ilike.%MAGISTRAL%,name.ilike.%AZUL%,price.lt.1000');
            
        // Borrar cualquier producto que tenga AZUL o precio < 1000 en 20LT
        const { data: deleted, error } = await supabase
            .from('dec_products')
            .delete()
            .or('name.ilike.%AZUL%,name.ilike.%MAGISTRAL AZUL%,price.eq.785.02');

        res.json({ success: true, encontrados: allProds, borrados: deleted, error });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// Endpoint para limpiar productos obsoletos/borradores de Supabase dec_products
app.get('/api/products/cleanup-outdated', requireCrmAuth, requireDirector, async (req, res) => {
    try {
        const { data: delId, error: errId } = await supabase
            .from('dec_products')
            .delete()
            .ilike('sku', '%_ID%');

        const { data: delZero, error: errZero } = await supabase
            .from('dec_products')
            .delete()
            .or('price.eq.0,status.eq.draft,status.eq.trash,name.ilike.%MAGISTRAL AZUL%');

        // Limpiar códigos temporales 'Web_' en la columna cuit de clientes
        await supabase
            .from('clientes')
            .update({ cuit: null })
            .ilike('cuit', 'Web_%');
            
        res.json({
            success: true,
            message: 'Borradores y productos obsoletos con sufijo _ID eliminados exitosamente de Supabase dec_products, y CUITs Web_ limpiados.',
            eliminados_id: delId,
            eliminados_cero: delZero
        });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// Endpoint para obtener la lista completa de productos (para Carga Masiva por Lote)
app.get('/api/products/all', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('dec_products')
            .select('id, name, sku, price, stock, image_url, stock_status')
            .not('sku', 'ilike', '%_ID%')
            .gt('price', 0)
            .order('name', { ascending: true })
            .limit(2000);

        if (error || !data || data.length === 0) {
            return res.json({ success: true, count: 0, products: [] });
        }

        const formatted = data.map(p => ({
            id: p.id,
            name: p.name,
            sku: p.sku,
            price: parseFloat(p.price || 0),
            regular_price: parseFloat(p.price || 0),
            stock: p.stock,
            image_url: p.image_url,
            stock_status: p.stock_status
        }));

        res.json({ success: true, count: formatted.length, products: formatted });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});


function getCategorySearchPatterns(cat) {
    if (!cat || cat === 'TODAS') return [];
    const c = cat.toUpperCase().trim();
    const map = {
        'CABOS': ['%CABO%', '%MANGO%'],
        'SECADORES': ['%SECADOR%'],
        'PAPELES': ['%PAPEL%'],
        'ESPONJAS': ['%ESPONJ%', '%FIBRA%'],
        'ESCOBILLONES': ['%ESCOB%'],
        'CEPILLOS': ['%CEPILL%'],
        'BAÑO': ['%BAÑO%', '%BANO%', '%SANITAR%'],
        'COCINA': ['%COCIN%', '%DESENG%'],
        'PILETA': ['%PILET%', '%CLORO%'],
        'AUTOMOVIL': ['%AUTO%'],
        'BOLSAS': ['%BOLSA%', '%RESIDUO%', '%CONSORCIO%'],
        'ENVASES': ['%ENVAS%', '%BIDON%'],
        'SAHUMERIOS': ['%SAHUM%', '%AROMA%'],
        'PERFUMERIA': ['%PERFUM%', '%FRAGANC%'],
        'TEXTILES': ['%TEXTIL%', '%PERFUMIN%', '%TRAPO%'],
        'JARDÍN': ['%JARDIN%', '%JARDÍN%', '%VERDE%'],
        'JARDIN': ['%JARDIN%', '%JARDÍN%', '%VERDE%'],
        'PLASTICOS': ['%PLAST%', '%BAZAR%'],
        'AEROSOLES': ['%AEROSOL%'],
        'PASTAS Y CONCENTRADOS': ['%PASTA%'],
        'PRODUCTOS PARA DILUIR': ['%DILUIR%', '%1+4%', '%1+9%'],
        'PRODUCTOS LIQUIDOS': ['%LIQUID%', '%QUIMICA GENERAL%'],
        'PRIMERAS MARCAS': ['%PRIMERAS MARCAS%', '%MARCAS%'],
        'OFERTAS SEMANALES': ['%OFERTA%'],
        'COMBOS EMPRENDEDORES': ['%COMBO%'],
        'HIGIENE PERSONAL': ['%HIGIENE%', '%TOCADOR%'],
        'JABON EN POLVO': ['%JABON EN POLVO%', '%POLVO%'],
        'JABON EN PAN': ['%JABON EN PAN%', '%PAN%'],
        'JABON DE TOCADOR': ['%TOCADOR%'],
        'BURLETES': ['%BURLETE%'],
        'REPELENTES': ['%REPELENT%', '%INSECTICID%'],
        'INSECTICIDAS': ['%INSECTICID%', '%REPELENT%'],
        'LIMPIEZA HOGAR': ['%LIMPIEZA%'],
        'KIOSCO Y VARIOS': ['%KIOSCO%', '%VARIOS%']
    };
    return map[c] || [`%${c}%`];
}

// Endpoint de búsqueda de productos por SKU o Nombre (Búsqueda exhaustiva en Supabase dec_products con soporte multi-palabra y WooCommerce)
app.get('/api/products/search', async (req, res) => {
    try {
        let rawQuery = (req.query.q || '').trim();
        let query = rawQuery.replace(/^sku:\s*/i, '').replace(/^sku\s+/i, '').trim();

        if (!query || query.length < 2) {
            return res.json({ success: true, count: 0, products: [] });
        }

        // 1. Búsqueda directa en Supabase dec_products (Multi-palabra en Nombre y SKU, sin límite restrictivo)
        const words = query.split(/\s+/).filter(w => w.length > 0);
        let dbQuery = supabase
            .from('dec_products')
            .select('id, name, sku, price, stock, image_url, stock_status, status, category')
            .not('sku', 'ilike', '%_ID%')
            .gt('price', 0);

        words.forEach(w => {
            const safeW = sanitizePostgrestVal(w);
            if (safeW) dbQuery = dbQuery.or(`name.ilike.%${safeW}%,sku.ilike.%${safeW}%`);
        });

        dbQuery = dbQuery.order('name', { ascending: true }).limit(500);

        let { data, error } = await dbQuery;

        if (data && data.length > 0) {
            const formatted = data.map(p => ({
                id: p.id,
                name: p.name,
                sku: p.sku,
                price: parseFloat(p.price || 0),
                regular_price: parseFloat(p.price || 0),
                stock: p.stock,
                image_url: p.image_url,
                stock_status: p.stock_status,
                status: p.status || 'publish',
                category: p.category || ''
            }));
            return res.json({ success: true, count: formatted.length, products: formatted });
        }

        return res.json({ success: true, count: 0, products: [] });

    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});


// Endpoint para editar Título, Precios, Categoría y Detalles de un Producto (Supabase)
app.post('/api/products/update-details', requireCrmAuth, async (req, res) => {
    try {
        const { sku, name, regular_price, sale_price, category, status, stock_status, image_base64, image_filename, is_new } = req.body;
        if (!sku && !name) {
            return res.status(400).json({ success: false, error: 'Se requiere el SKU o Nombre del producto.' });
        }

        const finalSku = sku || `QD-${Date.now().toString(36).toUpperCase()}`;
        const priceNum = parseFloat(sale_price || regular_price || 0);

        // 1. Subida de imagen si se adjuntó en base64
        let uploadedImageUrl = null;
        if (image_base64) {
            try {
                const saved = saveBase64Image(image_base64, image_filename || `${finalSku}.jpg`, `prod_${finalSku}`);
                uploadedImageUrl = await persistMedia(saved);
            } catch (e) {
                console.error('Error guardando foto de producto:', e.message);
            }
        }

        // 2. Actualizar o Insertar en Supabase dec_products
        let sbUpdated = false;
        const { data: existing } = await supabase.from('dec_products').select('id, sku').eq('sku', finalSku).maybeSingle();

        if (existing) {
            const updateDb = { updated_at: new Date().toISOString() };
            if (name) updateDb.name = name;
            if (priceNum > 0) updateDb.price = priceNum;
            if (category) updateDb.category = category;
            if (status) updateDb.status = status;
            if (stock_status) updateDb.stock_status = stock_status;
            if (uploadedImageUrl) updateDb.image_url = uploadedImageUrl;

            const { error: sbErr } = await supabase.from('dec_products').update(updateDb).eq('sku', finalSku);
            if (!sbErr) {
                sbUpdated = true;
                refreshProductCatalog();
                revalidateWebCache();
            }
        } else {
            const insertDb = {
                sku: finalSku,
                name: name || `Producto ${finalSku}`,
                price: priceNum,
                category: category || 'PRODUCTOS LIQUIDOS',
                stock_status: stock_status || 'instock',
                status: status || 'publish',
                type: 'simple',
                image_url: uploadedImageUrl || null,
                updated_at: new Date().toISOString()
            };
            const { error: sbErr } = await supabase.from('dec_products').insert([insertDb]);
            if (!sbErr) {
                sbUpdated = true;
                refreshProductCatalog();
            }
        }

        res.json({
            success: true,
            mensaje: `🎉 Producto '${name || finalSku}' guardado correctamente en Supabase.`,
            sku: finalSku,
            supabase_updated: sbUpdated
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Endpoint para Cambiar Estado de Producto (Publicado <-> Borrador / Pausado)
app.post('/api/products/toggle-status', requireCrmAuth, async (req, res) => {
    try {
        const { sku, status } = req.body;
        if (!sku) {
            return res.status(400).json({ success: false, error: 'SKU es requerido.' });
        }

        const newStatus = (status === 'draft' || status === 'borrador') ? 'draft' : 'publish';

        const { error: sbErr } = await supabase
            .from('dec_products')
            .update({ status: newStatus, updated_at: new Date().toISOString() })
            .eq('sku', sku);

        if (sbErr) throw sbErr;

        refreshProductCatalog();

        res.json({
            success: true,
            sku,
            status: newStatus,
            mensaje: newStatus === 'draft' ? `🟡 Producto ${sku} cambiado a Borrador (Pausado en Tienda).` : `🟢 Producto ${sku} publicado (Activo en Tienda).`
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Endpoint para Eliminar Producto (Supabase)
app.post('/api/products/delete', requireCrmAuth, requireDirector, async (req, res) => {
    try {
        const { sku } = req.body;
        if (!sku) {
            return res.status(400).json({ success: false, error: 'SKU es requerido.' });
        }

        const { error: sbErr } = await supabase
            .from('dec_products')
            .delete()
            .eq('sku', sku);

        if (sbErr) throw sbErr;

        refreshProductCatalog();

        res.json({
            success: true,
            sku,
            mensaje: `🗑️ Producto ${sku} eliminado correctamente de la base de datos.`
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Endpoint para Listar Todos los Borradores / Productos Pausados
app.get('/api/products/drafts', requireCrmAuth, async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('dec_products')
            .select('*')
            .eq('status', 'draft')
            .order('updated_at', { ascending: false });

        if (error) throw error;

        res.json({
            success: true,
            count: (data || []).length,
            drafts: data || []
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Endpoint para Listar Productos Publicados (Activos en Tienda con Filtro Inteligente de Categorías)
app.get('/api/products/published', async (req, res) => {
    try {
        const query = (req.query.q || '').trim();
        const category = (req.query.category || '').trim();
        const limit = parseInt(req.query.limit || '500');

        let dbQuery = supabase
            .from('dec_products')
            .select('*')
            .neq('status', 'draft')
            .not('sku', 'ilike', '%_ID%')
            .gt('price', 0);

        if (category && category !== 'TODAS') {
            if (category === 'ESCOBILLONES') {
                dbQuery = dbQuery.or('name.ilike.%ESCOB%,category.ilike.%ESCOBILLON%');
            } else if (category === 'CEPILLOS') {
                dbQuery = dbQuery.or('name.ilike.%CEPILL%,category.ilike.%CEPILLO%');
            } else {
                const patterns = getCategorySearchPatterns(category);
                if (patterns.length > 0) {
                    const orClause = patterns.map(p => `category.ilike.${p}`).join(',');
                    dbQuery = dbQuery.or(orClause);
                }
            }
        }

        if (query) {
            const words = query.split(/\s+/).filter(w => w.length > 0);
            words.forEach(w => {
                const safeW = sanitizePostgrestVal(w);
                if (safeW) dbQuery = dbQuery.or(`name.ilike.%${safeW}%,sku.ilike.%${safeW}%`);
            });
        }

        dbQuery = dbQuery.order('name', { ascending: true }).limit(limit);

        const { data, error } = await dbQuery;
        if (error) throw error;

        res.json({
            success: true,
            count: (data || []).length,
            products: data || []
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Endpoint para Carga Masiva de Productos y Variaciones vía Excel / CSV
app.post('/api/products/bulk-excel', requireCrmAuth, async (req, res) => {
    try {
        const { rows, paste_text } = req.body;
        let itemsToProcess = [];

        function parseArgentinePrice(val) {
            if (typeof val === 'number') return val;
            if (!val) return 0;
            let s = String(val).replace(/[\$]/g, '').trim();
            if (s.includes('.') && s.includes(',')) {
                s = s.replace(/\./g, '').replace(',', '.');
            } else if (s.includes(',')) {
                s = s.replace(',', '.');
            }
            const n = parseFloat(s);
            return isNaN(n) ? 0 : n;
        }

        function normText(str) {
            return (str || '')
                .toLowerCase()
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .replace(/&/g, 'y')
                .replace(/,/g, '.')
                .replace(/[^a-z0-9]/g, ' ')
                .replace(/s\b/g, '')
                .replace(/\s+/g, ' ')
                .trim();
        }

        if (Array.isArray(rows) && rows.length > 0) {
            itemsToProcess = rows;
        } else if (paste_text) {
            const lines = paste_text.split('\n');
            lines.forEach(l => {
                const parts = l.split(/[\t,;]/);
                if (parts.length >= 2) {
                    itemsToProcess.push({
                        sku: parts[0].trim(),
                        name: parts[1].trim(),
                        price: parseArgentinePrice(parts[2])
                    });
                }
            });
        }

        if (itemsToProcess.length === 0) {
            return res.status(400).json({ success: false, error: 'No se enviaron filas válidas para procesar.' });
        }

        // 1. Obtener catálogo existente de dec_products para matching inteligente por SKU o Nombre
        const existingProducts = await fetchAllProductsFromSupabase();
        const existingBySku = new Map();
        const existingByName = new Map();

        existingProducts.forEach(p => {
            if (p.sku) existingBySku.set(p.sku.toLowerCase().trim(), p);
            if (p.name) existingByName.set(normText(p.name), p);
        });

        let updatedCount = 0;
        let insertedCount = 0;
        let skippedZeroCount = 0;
        const productsToSyncWC = [];

        function normalizeWooCategory(rawCat) {
            if (!rawCat) return 'General';
            const c = String(rawCat).trim();
            const clean = c.toLowerCase()
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .replace(/[^a-z0-9]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();

            if (clean.includes('esponja') || clean.includes('fibra')) return 'ESPONJAS';
            if (clean.includes('plastic') || clean.includes('bazar')) return 'PLASTICO';
            if (clean.includes('textil') || clean.includes('trapo') || clean.includes('rejilla') || clean.includes('repasador')) return 'TEXTILES';
            if (clean.includes('sahumerio') || clean.includes('aroma')) return 'SAHUMERIOS';
            if (clean.includes('pasta') || clean.includes('concentrad') || clean.includes('diluir')) return 'PASTAS Y CONCENTRADOS';
            if (clean.includes('liquido') || clean.includes('lavandina') || clean.includes('jabon liquid')) return 'PRODUCTOS LIQUIDOS';
            if (clean.includes('papel') || clean.includes('higienic') || clean.includes('rollo')) return 'PAPELES';
            if (clean.includes('kiosco') || clean.includes('vario')) return 'KIOSCO Y VARIOS';
            if (clean.includes('envase') || clean.includes('bidon') || clean.includes('pulverizador')) return 'ENVASES';
            if (clean.includes('bano') || clean.includes('sanitari') || clean.includes('inodoro')) return 'BAÑO';
            if (clean.includes('cocina') || clean.includes('desengrasan') || clean.includes('vajilla')) return 'COCINA';
            if (clean.includes('auto') || clean.includes('automotor') || clean.includes('lavadero')) return 'AUTOMOVIL';
            if (clean.includes('cabo') || clean.includes('mango')) return 'CABOS';
            if (clean.includes('jardin') || clean.includes('verde')) return 'JARDÍN';
            if (clean.includes('pilet') || clean.includes('cloro') || clean.includes('alguicida')) return 'PILETA';
            if (clean.includes('perfumeria') || clean.includes('difusor') || clean.includes('perfumina')) return 'PERFUMERIA';
            if (clean.includes('higiene personal') || clean.includes('toallit') || clean.includes('dental') || clean.includes('afeitar')) return 'HIGIENE PERSONAL';
            if (clean.includes('jabon tocador') || clean.includes('tocador')) return 'JABÓN DE TOCADOR';
            if (clean.includes('jabon en polvo') || clean.includes('jabon polvo')) return 'JABON EN POLVO';
            if (clean.includes('jabon en pan') || clean.includes('jabon pan')) return 'JABON EN PAN';
            if (clean.includes('escobillon') || clean.includes('escoba')) return 'ESCOBILLONES';
            if (clean.includes('cepillo')) return 'CEPILLOS';
            if (clean.includes('secador')) return 'SECADORES';
            if (clean.includes('insecticida') || clean.includes('espiral') || clean.includes('pum')) return 'INSECTICIDAS';
            if (clean.includes('repelente') || clean.includes('off')) return 'REPELENTES';
            if (clean.includes('burlete')) return 'BURLETES';
            if (clean.includes('aplicador') || clean.includes('gatillo')) return 'APLICADORES';
            if (clean.includes('oferta') || clean.includes('combo')) return 'OFERTAS SEMANALES';
            if (clean.includes('primera marca') || clean.includes('ala') || clean.includes('skip') || clean.includes('raid')) return 'PRIMERAS MARCAS';

            return c;
        }

        const productsToUpdateSupa = [];
        const productsToInsertSupa = [];

        for (const r of itemsToProcess) {
            const rawSku = (r.sku || r['SKU'] || r['Sku'] || r['ID'] || '').toString().trim();
            const rawName = (r.name || r['Nombre del Producto / Variación'] || r['Nombre del Producto / Variacin'] || r['Nombre'] || r['Producto'] || '').toString().trim();
            const price = parseArgentinePrice(r.price || r['Precio ($)'] || r['Precio'] || r['Precio normal'] || r['Precio Normal'] || r['Precio Regular'] || r['Precio Final (Mayorista)']);
            const rawCat = (r.cat || r.category || r['Categorías'] || r['Categoría'] || r['Categoría Sugerida'] || 'General').toString().trim();
            const cat = normalizeWooCategory(rawCat);
            const stockRaw = (r.stock || r.stock_status || r['Estado de Stock'] || r['Stock'] || 'instock').toString().toLowerCase();
            const stockStatus = (stockRaw.includes('agotado') || stockRaw.includes('out of stock') || stockRaw.includes('outofstock') || stockRaw === '0') ? 'outofstock' : 'instock';
            const statusRaw = (r.status || r['Estado'] || r['estado'] || 'ACTIVO').toString().toUpperCase();
            const status = (statusRaw.includes('INACTIVO') || statusRaw.includes('BORRADOR') || statusRaw.includes('DRAFT')) ? 'draft' : 'publish';

            if (!rawName) continue;

            if (price <= 0) {
                skippedZeroCount++;
                continue;
            }

            let matched = null;
            if (rawSku && rawSku.toUpperCase().startsWith('QD-') && existingBySku.has(rawSku.toLowerCase())) {
                matched = existingBySku.get(rawSku.toLowerCase());
            } else if (existingByName.has(normText(rawName))) {
                matched = existingByName.get(normText(rawName));
            }

            if (matched) {
                productsToUpdateSupa.push({
                    id: matched.id,
                    sku: matched.sku,
                    name: matched.name,
                    price: price,
                    category: (cat && cat !== 'General') ? cat : matched.category,
                    stock_status: stockStatus,
                    status: status,
                    updated_at: new Date().toISOString()
                });
                productsToSyncWC.push({
                    id: matched.id,
                    sku: matched.sku,
                    name: matched.name,
                    price: price,
                    category: (cat && cat !== 'General') ? cat : matched.category,
                    stock_status: stockStatus,
                    status: status
                });
            } else {
                const finalSku = (rawSku && rawSku.toUpperCase().startsWith('QD-')) ? rawSku.toUpperCase() : `QD-IMP-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 1000)}`;
                productsToInsertSupa.push({
                    sku: finalSku,
                    name: rawName,
                    price: price,
                    category: cat,
                    stock_status: stockStatus,
                    status: status,
                    type: 'simple',
                    updated_at: new Date().toISOString()
                });
                productsToSyncWC.push({
                    sku: finalSku,
                    name: rawName,
                    price: price,
                    category: cat,
                    stock_status: stockStatus,
                    status: status
                });
            }
        }

        // 1. Actualización ultrarrápida en Supabase en chunks paralelos
        const supaChunkSize = 50;
        for (let i = 0; i < productsToUpdateSupa.length; i += supaChunkSize) {
            const chunk = productsToUpdateSupa.slice(i, i + supaChunkSize);
            await Promise.all(chunk.map(p => 
                supabase.from('dec_products')
                    .update({ price: p.price, category: p.category, stock_status: p.stock_status, status: p.status, updated_at: p.updated_at })
                    .eq('id', p.id)
            ));
            updatedCount += chunk.length;
        }

        // 2. Inserciones en Supabase (Productos Nuevos sin imagen)
        if (productsToInsertSupa.length > 0) {
            const { error: insErr } = await supabase.from('dec_products').insert(productsToInsertSupa);
            if (!insErr) insertedCount += productsToInsertSupa.length;
        }

        // Purgar y refrescar memoria caché de Dani para reflejar cambios en tiempo real
        lastCatalogFetch = 0;
        await refreshProductCatalog();
        revalidateWebCache();

        res.json({
            success: true,
            updated: updatedCount,
            inserted: insertedCount,
            nuevos_productos: productsToInsertSupa.map(p => ({
                sku: p.sku,
                name: p.name,
                category: p.category,
                price: p.price,
                stock: p.stock_status,
                image_status: 'PENDIENTE DE FOTO',
                archivo_foto_sugerido: `${p.sku}.jpg`
            })),
            skipped_zero: skippedZeroCount,
            processed: updatedCount + insertedCount,
            mensaje: `🎉 ¡Carga Masiva completada con éxito en Supabase! Se actualizaron ${updatedCount} productos y se crearon ${insertedCount} productos nuevos. (${skippedZeroCount} items con precio $0 fueron protegidos).`
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});
app.post('/api/crm/update-homepage-html', requireCrmAuth, async (req, res) => {
    try {
        lastCatalogFetch = 0;
        await refreshProductCatalog();
        const total = Array.isArray(PRODUCT_CATALOG_CACHE) ? PRODUCT_CATALOG_CACHE.length : 0;
        res.json({
            success: true,
            total,
            mensaje: `🎉 ¡Catálogo Web y memoria RAM de la IA Dani sincronizados con éxito! (${total} productos activos y 32 categorías oficiales actualizadas en vivo).`
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Endpoint para procesar instrucciones de catálogo en lenguaje natural con IA (Sub-tab 8: Instrucción IA / Voz)
app.post('/api/crm/ejecutar-instruccion-ia', requireCrmAuth, requireDirector, async (req, res) => {
    try {
        const { prompt } = req.body;
        if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
            return res.status(400).json({ success: false, error: 'Por favor ingresá una instrucción válida.' });
        }

        const systemInstruction = `Sos el asistente de administración de catálogo de Química DEC.
Analizá la instrucción del administrador y devolvé ÚNICAMENTE un objeto JSON válido con la siguiente estructura (sin markdown ni texto extra):
{
  "accion": "aumentar_porcentaje" | "descontar_porcentaje" | "fijar_precio" | "pausar" | "activar",
  "valor": number,
  "filtro_nombre": string,
  "filtro_presentacion": string,
  "filtro_categoria": string,
  "explicacion": string
}`;

        const completion = await groq.chat.completions.create({
            model: 'llama-3.3-70b-versatile',
            messages: [
                { role: 'system', content: systemInstruction },
                { role: 'user', content: prompt.trim() }
            ],
            temperature: 0.1,
            response_format: { type: 'json_object' }
        });

        const parsed = JSON.parse(completion.choices[0]?.message?.content || '{}');
        if (!parsed.accion) {
            return res.status(400).json({ success: false, error: 'No se pudo interpretar una acción clara del comando.' });
        }

        let query = supabase.from('dec_products').select('id, sku, name, price, category, status');
        if (parsed.filtro_nombre) {
            query = query.ilike('name', `%${parsed.filtro_nombre}%`);
        }
        if (parsed.filtro_presentacion) {
            query = query.ilike('name', `%${parsed.filtro_presentacion}%`);
        }
        if (parsed.filtro_categoria) {
            query = query.ilike('category', `%${parsed.filtro_categoria}%`);
        }

        const { data: matched, error: qErr } = await query.limit(500);
        if (qErr) throw qErr;

        if (!matched || matched.length === 0) {
            return res.json({
                success: false,
                error: `No se encontraron productos que coincidan con el filtro (${parsed.filtro_nombre || parsed.filtro_categoria || 'especificado'}).`
            });
        }

        let updatedCount = 0;
        const val = parseFloat(parsed.valor) || 0;

        for (const p of matched) {
            const updateFields = { updated_at: new Date().toISOString() };
            if (parsed.accion === 'aumentar_porcentaje' && val > 0) {
                updateFields.price = Math.round(parseFloat(p.price || 0) * (1 + val / 100));
            } else if (parsed.accion === 'descontar_porcentaje' && val > 0) {
                updateFields.price = Math.max(1, Math.round(parseFloat(p.price || 0) * (1 - val / 100)));
            } else if (parsed.accion === 'fijar_precio' && val > 0) {
                updateFields.price = val;
            } else if (parsed.accion === 'pausar') {
                updateFields.status = 'draft';
            } else if (parsed.accion === 'activar') {
                updateFields.status = 'publish';
            } else {
                continue;
            }

            const { error: uErr } = await supabase.from('dec_products').update(updateFields).eq('id', p.id);
            if (!uErr) updatedCount++;
        }

        lastCatalogFetch = 0;
        await refreshProductCatalog();

        res.json({
            success: true,
            updated: updatedCount,
            interpretacion: parsed,
            mensaje: `🤖 IA ejecutó: "${parsed.explicacion || prompt}". Se actualizaron ${updatedCount} productos en Supabase y se refrescó la memoria de Dani.`
        });
    } catch (err) {
        console.error('[IA ADMIN ERROR]:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/combos', async (req, res) => {
    try {
        const officialComboSkus = [
            'QD-CMB-EMP-001',
            'QD-CMB-EMP-002',
            'QD-CMB-EMP-003',
            'QD-CMB-EMP-004',
            'QD-CMB-PST-001',
            'QD-CMB-PST-002'
        ];
        const { data: dbCombos, error } = await supabase
            .from('dec_products')
            .select('*')
            .in('sku', officialComboSkus)
            .order('name');

        if (error) throw error;

        const officialMeta = {
            'QD-CMB-EMP-001': {
                name: 'COMBO EMPRENDEDOR N1',
                featured_image: 'https://quimicadec.com/wp-content/uploads/2026/08/portada_QD-CMB-EMP-001_1785619872774.webp'
            },
            'QD-CMB-EMP-002': {
                name: 'COMBO EMPRENDEDOR N2',
                featured_image: 'https://quimicadec.com/wp-content/uploads/2026/08/portada_QD-CMB-EMP-002_1785620034299.webp'
            },
            'QD-CMB-EMP-003': {
                name: 'COMBO EMPRENDEDOR N3',
                featured_image: 'https://quimicadec.com/wp-content/uploads/2026/08/portada_QD-CMB-EMP-003_1785620284722.webp'
            },
            'QD-CMB-EMP-004': {
                name: 'COMBO EMPRENDEDOR N4',
                featured_image: 'https://quimicadec.com/wp-content/uploads/2026/08/portada_QD-CMB-EMP-004_1785620460606.webp'
            },
            'QD-CMB-PST-001': {
                name: 'COMBO EMPRENDEDOR PASTAS N1',
                featured_image: 'https://quimicadec.com/wp-content/uploads/2026/08/portada_QD-CMB-PST-001_1785614478240.webp'
            },
            'QD-CMB-PST-002': {
                name: 'COMBO EMPRENDEDOR PASTAS N2',
                featured_image: 'https://quimicadec.com/wp-content/uploads/2026/08/portada_QD-CMB-PST-002_1785615998121.webp'
            }
        };

        const combos = (dbCombos || []).map(p => {
            const meta = officialMeta[p.sku] || {};
            const img = p.image_url || meta.featured_image || '';
            return {
                id: p.id,
                sku: p.sku,
                name: p.name,
                price: p.price,
                regular_price: p.price,
                sale_price: null,
                image: img,
                image_url: img,
                featured_url: img,
                gallery: img ? [img] : [],
                status: p.status || 'publish',
                stock_status: p.stock_status || 'instock'
            };
        });

        res.json({ success: true, combos });
    } catch (e) {
        console.error('[API COMBOS ERROR]:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/combos/delete-image', requireCrmAuth, requirePermission('can_edit_content'), async (req, res) => {
    try {
        const { sku } = req.body;
        if (!sku) return res.status(400).json({ success: false, error: 'SKU requerido' });
        await supabase.from('dec_products').update({ image_url: null, updated_at: new Date().toISOString() }).eq('sku', sku);
        res.json({ success: true, mensaje: `Imagen removida del combo ${sku}` });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/combos/auto-link-skus', requireCrmAuth, async (req, res) => {
    try {
        const comboSku = req.body.comboSku || req.body.combo_sku;
        const productSkus = req.body.productSkus || req.body.sku_list;
        if (!comboSku) return res.status(400).json({ success: false, error: 'comboSku requerido' });
        const skuList = (typeof productSkus === 'string' ? productSkus.split(/[\s,;]+/) : productSkus || [])
            .map(s => s.trim())
            .filter(Boolean);

        const { data: prods } = await supabase
            .from('dec_products')
            .select('sku, image_url')
            .in('sku', skuList)
            .not('image_url', 'is', null);

        const images = (prods || []).map(p => p.image_url).filter(Boolean);
        if (images.length > 0) {
            await supabase.from('dec_products').update({ image_url: images[0], updated_at: new Date().toISOString() }).eq('sku', comboSku);
        }

        res.json({ success: true, linked_count: images.length, images });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/categories/banners', requireCrmAuth, async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('dec_products')
            .select('sku, image_url')
            .eq('category', 'BANNER_SISTEMA');

        if (error) throw error;

        const banners = {};
        for (const row of (data || [])) {
            if (row.sku && row.image_url) {
                const slug = row.sku.replace(/^BANNER-/, '');
                banners[slug] = row.image_url;
            }
        }
        res.json({ success: true, banners });
    } catch (e) {
        console.error('[GET BANNERS ERROR]:', e.message);
        res.status(500).json({ success: false, error: 'Error interno al consultar banners' });
    }
});

app.post('/api/categories/upload-banner', requireCrmAuth, requirePermission('can_edit_content'), async (req, res) => {
    const stepsLog = [];
    try {
        const { categoryKey, imageBase64, imageUrl, filename } = req.body;
        if (!categoryKey) {
            return res.status(400).json({ success: false, error: 'Se requiere categoryKey o slug.' });
        }

        stepsLog.push(`1. Procesando banner para categoría "${categoryKey}"...`);
        let finalBannerUrl = imageUrl || '';

        if (imageBase64) {
            const saved = saveBase64Image(imageBase64, `banner_${categoryKey}_${Date.now()}.${(filename || 'x.jpg').split('.').pop().toLowerCase()}`, `banner_${categoryKey}`);
            finalBannerUrl = await persistMedia(saved);
            stepsLog.push('2. Imagen guardada de forma persistente (' + finalBannerUrl + ')');
        }

        // Registrar el banner de la categoría para que la web lo lea en vivo
        const { error: regErr } = await supabase.from('dec_products').upsert({
            sku: 'BANNER-' + categoryKey,
            name: 'BANNER ' + categoryKey,
            category: 'BANNER_SISTEMA',
            status: 'draft',
            price: 0,
            image_url: finalBannerUrl
        }, { onConflict: 'sku' });
        if (regErr) throw new Error('No se pudo registrar el banner: ' + regErr.message);
        stepsLog.push('3. Banner registrado: la web lo muestra en vivo.');
        revalidateWebCache();

        res.json({
            success: true,
            mensaje: `✅ Banner asignado con éxito a la categoría ${categoryKey}`,
            image_url: finalBannerUrl,
            steps: stepsLog
        });
    } catch (e) {
        console.error('[UPLOAD BANNER ERROR]:', e.message);
        res.status(500).json({ success: false, error: e.message, steps: stepsLog });
    }
});

app.get('/api/ofertas', async (req, res) => {
    try {
        const { data: prods, error } = await supabase
            .from('dec_products')
            .select('*')
            .or('category.ilike.%oferta%,name.ilike.%oferta%,sku.ilike.QD-OFRT%')
            .order('name');

        if (error) throw error;

        const ofertas = (prods || []).map(p => ({
            id: p.id,
            sku: p.sku,
            name: p.name,
            regular_price: p.price,
            sale_price: p.price,
            featured_url: p.image_url || '',
            gallery_items: [p.image_url].filter(Boolean),
            status: p.status || 'publish'
        }));

        res.json({ success: true, ofertas });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint de Carga e Integración Directa de Imagen a Supabase y Almacenamiento Local
app.post('/api/products/upload-image', requireCrmAuth, async (req, res) => {
    try {
        const { sku, imageBase64, imageUrl, filename, mode } = req.body;
        if (!sku) {
            return res.status(400).json({ success: false, error: 'Se requiere el SKU del producto.' });
        }
        if (!imageBase64 && !imageUrl) {
            return res.status(400).json({ success: false, error: 'Se requiere la imagen en Base64 o la URL de la imagen.' });
        }

        let uploadedUrl = imageUrl || '';

        if (imageBase64) {
            const saved = saveBase64Image(imageBase64, filename || `producto_${sku}.jpg`, `prod_${sku}`);
            uploadedUrl = saved.publicUrl;

            uploadedUrl = await persistMedia(saved);
        }

        // Actualizar Supabase (tabla dec_products)
        let dbUpdated = false;
        if (uploadedUrl) {
            const { error: sbError } = await supabase
                .from('dec_products')
                .update({ 
                    image_url: uploadedUrl,
                    updated_at: new Date().toISOString()
                })
                .eq('sku', sku);

            if (!sbError) dbUpdated = true;
        }

        refreshProductCatalog();

        res.json({
            success: true,
            mensaje: `✅ Imagen asignada con éxito al producto SKU ${sku}.`,
            sku: sku,
            image_url: uploadedUrl,
            supabase_synced: dbUpdated
        });

    } catch (err) {
        console.error('[UPLOAD IMAGE ERROR]:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Endpoint de Carga Masiva de Imágenes (Lotes automáticos)
app.post('/api/products/bulk-upload-images', requireCrmAuth, async (req, res) => {
    try {
        const { images } = req.body;
        if (!Array.isArray(images) || images.length === 0) {
            return res.status(400).json({ success: false, error: 'Se requiere una lista de imágenes.' });
        }

        let processed = 0;
        let successful = 0;
        const results = [];

        for (const item of images) {
            const { sku, imageBase64, filename } = item;
            if (!sku || !imageBase64) continue;

            try {
                const saved = saveBase64Image(imageBase64, filename || `producto_${sku}.jpg`, `prod_${sku}`);
                const uploadedUrl = await persistMedia(saved);

                await supabase
                    .from('dec_products')
                    .update({ 
                        image_url: uploadedUrl,
                        updated_at: new Date().toISOString()
                    })
                    .eq('sku', sku);

                successful++;
                results.push({ sku, success: true, image_url: uploadedUrl });
            } catch (errOne) {
                results.push({ sku, success: false, error: errOne.message });
            }
            processed++;
        }

        refreshProductCatalog();

        res.json({
            success: true,
            total: images.length,
            processed,
            successful,
            results
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});


// =========================================================================
// GESTOR DE ACTUALIZACIÓN MASIVA DE PRECIOS (% Y MONTO FIJO)
// =========================================================================

// 1. Obtener lista completa de productos para la grilla de precios (3.500+ productos y 32 categorías)
app.get('/api/crm/catalogo-precios-lista', requireCrmAuth, async (req, res) => {
    try {
        let data = [];
        if (PRODUCT_CATALOG_CACHE && PRODUCT_CATALOG_CACHE.length > 500) {
            data = PRODUCT_CATALOG_CACHE;
        } else {
            let page = 0;
            const pageSize = 1000;
            while (true) {
                const offset = page * pageSize;
                const { data: pageData, error: pageErr } = await supabase
                    .from('dec_products')
                    .select('id, sku, name, price, category, stock_status, status, image_url')
                    .gt('price', 0)
                    .order('name', { ascending: true })
                    .range(offset, offset + pageSize - 1);

                if (pageErr || !pageData || pageData.length === 0) break;
                data.push(...pageData);
                if (pageData.length < pageSize) break;
                page++;
            }
        }

        if (!data || data.length === 0) {
            console.warn('[PRECIOS] Fallback a caché local: sin datos');
            if (Array.isArray(PRODUCT_CATALOG_CACHE) && PRODUCT_CATALOG_CACHE.length > 0) {
                data = PRODUCT_CATALOG_CACHE.map((p, idx) => ({
                    id: p.id || `cache_${idx}`,
                    sku: p.sku || `QD-${idx}`,
                    name: p.name,
                    price: parseFloat(p.price || 0),
                    category: p.category,
                    stock_status: p.stock_status || 'instock',
                    status: 'publish'
                }));
            }
        }

        const CATEGORIAS_OFICIALES_32 = [
            "Ofertas Semanales",
            "Combos Emprendedores",
            "Productos Líquidos",
            "Productos para Diluir",
            "Primeras Marcas",
            "Pastas y Concentrados",
            "Aerosoles",
            "Jabón en Polvo",
            "Jabón en Pan",
            "Esponjas",
            "Escobillones",
            "Cepillos",
            "Secadores",
            "Cabos",
            "Burlete",
            "Bolsas",
            "Envases",
            "Baño",
            "Cocina",
            "Perfumería",
            "Sahumerios",
            "Textiles",
            "Papeles",
            "Repelentes",
            "Insecticidas",
            "Higiene Personal",
            "Jabón Tocador",
            "Jardín",
            "Pileta",
            "Automóvil",
            "Kiosco y Varios",
            "Plásticos"
        ];

        function inferirCategoriaPorNombre(name) {
            const n = (name || '').toUpperCase();
            if (n.includes('OFERTA')) return 'Ofertas Semanales';
            if (n.includes('COMBO')) return 'Combos Emprendedores';
            if (n.includes('SAHUMERIO') || n.includes('AMOGH') || (/\bCONOS?\b/.test(n)) || n.includes('AROMANZA') || n.includes('ILUMINARTE') || n.includes('SAGRADA MADRE') || n.includes('TUK TUK') || n.includes('PORTA SAHUMERIO')) return 'Sahumerios';
            if (n.includes('CLORO') || n.includes('BOYA') || n.includes('ALGUICIDA') || n.includes('CLARIFICANTE') || n.includes('PASTILLA PILETA') || n.includes('PILETA')) return 'Pileta';
            if (n.includes('CESTO') || n.includes('CANASTO') || n.includes('PLASTICO') || n.includes('PLÁSTICO') || n.includes('BROCHE') || n.includes('PALANGANA') || n.includes('BALDE') || n.includes('FUENTON') || n.includes('PALA')) return 'Plásticos';
            if (n.includes('1+4') || n.includes('DILUIR') || n.includes('PARA DILUIR') || n.includes('1+9') || n.includes('1+20') || n.includes('1+50')) return 'Productos para Diluir';
            if (n.includes('PASTA')) return 'Pastas y Concentrados';
            if (n.includes('DETERGENTE') || n.includes('DESENGRASANTE') || n.includes('LAVAVAJILLA') || n.includes('COCINA')) return 'Cocina';
            if (n.includes('BAÑO') || n.includes('INODORO') || n.includes('HARPIC') || n.includes('PATO PURIFIC')) return 'Baño';
            if (n.includes('AEROSOL') || n.includes('BLEM') || n.includes('GLADE') || n.includes('POETT AEROSOL')) return 'Aerosoles';
            if (n.includes('JABON EN POLVO') || n.includes('JABÓN EN POLVO') || n.includes('MATIC') || n.includes('GRANBY POLVO') || n.includes('ALA POLVO')) return 'Jabón en Polvo';
            if (n.includes('JABON EN PAN') || n.includes('JABÓN EN PAN') || n.includes('PAN DE LAVAR') || n.includes('JABON BLANCO')) return 'Jabón en Pan';
            if (n.includes('JABON TOCADOR') || n.includes('JABÓN TOCADOR') || n.includes('DOVE') || n.includes('REXONA') || n.includes('LUX') || n.includes('PLUSBELLE')) return 'Jabón Tocador';
            if (n.includes('DENTAL') || n.includes('COLGATE') || n.includes('ALGODON') || n.includes('ALGODÓN') || n.includes('SHAMPOO PLUS') || n.includes('ACONDICIONADOR')) return 'Higiene Personal';
            if (n.includes('CONCENTRADO')) return 'Pastas y Concentrados';
            if (n.includes('AUTO') || n.includes('SILICONA') || n.includes('SHAMPOO AUTO') || n.includes('REVIVIDOR') || n.includes('PINITO')) return 'Automóvil';
            if (n.includes('PAPEL') || n.includes('HIGIENICO') || n.includes('HIGIÉNICO') || n.includes('MORITA') || n.includes('HIGHPEL') || n.includes('MAXISEC') || n.includes('ROLLO COCINA') || n.includes('SERVILLETA')) return 'Papeles';
            if (n.includes('BOLSA') || n.includes('RESIDUO') || n.includes('CONSORCIO') || n.includes('CAMISETA')) return 'Bolsas';
            if (n.includes('ESPONJA') || n.includes('FIBRA') || n.includes('VIRANA')) return 'Esponjas';
            if (n.includes('ESCOBILLON') || n.includes('ESCOBA')) return 'Escobillones';
            if (n.includes('CEPILLO')) return 'Cepillos';
            if (n.includes('SECADOR')) return 'Secadores';
            if (n.includes('CABO') || n.includes('MANGO')) return 'Cabos';
            if (n.includes('BURLETE')) return 'Burlete';
            if (n.includes('ENVAS') || n.includes('BIDON') || n.includes('PULVERIZADOR') || n.includes('GATILLO')) return 'Envases';
            if (n.includes('REPELENTE') || n.includes('OFF') || n.includes('FUYI REPELENTE')) return 'Repelentes';
            if (n.includes('INSECTICIDA') || n.includes('ESPIRAL') || n.includes('RAID') || n.includes('BAYGON')) return 'Insecticidas';
            if (n.includes('JARDIN') || n.includes('JARDÍN') || n.includes('TIERRA') || n.includes('MACETA')) return 'Jardín';
            if (n.includes('PERFUMERIA') || n.includes('PERFUMERÍA') || n.includes('DIFUSOR') || n.includes('AROMATIZADOR')) return 'Perfumería';
            if (n.includes('TRAPO') || n.includes('REJILLA') || n.includes('FRANELA') || n.includes('PERFUMINA') || n.includes('TEXTIL')) return 'Textiles';
            if (n.includes('JABON LIQUIDO') || n.includes('JABÓN LÍQUIDO') || n.includes('SUAVIZANTE') || n.includes('LAVANDINA') || n.includes('DESODORANTE') || n.includes('CERA')) return 'Productos Líquidos';
            return 'Kiosco y Varios';
        }

        const catMap = {
            'OFERTAS': 'Ofertas Semanales',
            'OFERTAS SEMANALES': 'Ofertas Semanales',
            'COMBOS': 'Combos Emprendedores',
            'COMBOS EMPRENDEDORES': 'Combos Emprendedores',
            'PRIMERAS MARCAS': 'Primeras Marcas',
            'AEROSOL': 'Aerosoles',
            'AEROSOLES': 'Aerosoles',
            'SAHUMERIOS': 'Sahumerios',
            'SAHUMERIOS - MINORISTA': 'Sahumerios',
            'SAHUMERIOS & AROMAS': 'Sahumerios',
            'APLICADORES': 'Envases',
            'APLICADORES & GATILLOS': 'Envases',
            'ENVASES': 'Envases',
            'ENVASES & BIDONES': 'Envases',
            'AUTOMOVIL': 'Automóvil',
            'AUTOMÓVIL': 'Automóvil',
            'AUTOMOTOR': 'Automóvil',
            'BAÑO': 'Baño',
            'BAÑO & SANITARIOS': 'Baño',
            'BOLSAS': 'Bolsas',
            'BOLSAS DE RESIDUO & CONSORCIO': 'Bolsas',
            'BURLETE': 'Burlete',
            'BURLETES': 'Burlete',
            'BURLETES & AISLANTES': 'Burlete',
            'CABOS': 'Cabos',
            'CABOS & MANGOS': 'Cabos',
            'CABOS METALICOS': 'Cabos',
            'CEPILLOS': 'Cepillos',
            'CEPILLOS & ESCOBAS': 'Cepillos',
            'ESCOBILLONES': 'Escobillones',
            'ESCOBAS': 'Escobillones',
            'ESCOBAS & CEPILLOS': 'Escobillones',
            'ESCOBILLONES, ESCOBAS & CEPILLOS': 'Escobillones',
            'COCINA': 'Cocina',
            'COCINA & DESENGRASANTES': 'Cocina',
            'CONCENTRADOS': 'Pastas y Concentrados',
            'PASTAS Y CONCENTRADOS': 'Pastas y Concentrados',
            'PASTAS & CONCENTRADOS': 'Pastas y Concentrados',
            'DIFUSORES': 'Perfumería',
            'DIFUSORES & AROMATIZADORES': 'Perfumería',
            'PERFUMERIA': 'Perfumería',
            'PERFUMERÍA': 'Perfumería',
            'PERFUMERÍA & FRAGANCIAS': 'Perfumería',
            'ESPONJAS': 'Esponjas',
            'ESPONJAS & FIBRAS': 'Esponjas',
            'FOCOS': 'Kiosco y Varios',
            'FOCOS & ELECTRICIDAD': 'Kiosco y Varios',
            'HIGIENE PERSONAL': 'Higiene Personal',
            'INSECTICIDAS': 'Insecticidas',
            'INSECTICIDAS & REPELENTES': 'Insecticidas',
            'REPELENTES': 'Repelentes',
            'JABON EN PAN': 'Jabón en Pan',
            'JABÓN EN PAN': 'Jabón en Pan',
            'JABON EN POLVO': 'Jabón en Polvo',
            'JABÓN EN POLVO': 'Jabón en Polvo',
            'JABON TOCADOR': 'Jabón Tocador',
            'JABÓN TOCADOR': 'Jabón Tocador',
            'JARDIN': 'Jardín',
            'JARDÍN': 'Jardín',
            'JARDIN & ESPACIOS VERDES': 'Jardín',
            'KIOSCO': 'Kiosco y Varios',
            'KIOSCO Y VARIOS': 'Kiosco y Varios',
            'KIOSCO & VARIOS': 'Kiosco y Varios',
            'LIQUIDOS': 'Productos Líquidos',
            'LIQUIDOS MINORISTA': 'Productos Líquidos',
            'PRODUCTOS LIQUIDOS': 'Productos Líquidos',
            'PRODUCTOS LÍQUIDOS': 'Productos Líquidos',
            'PRODUCTOS LÍQUIDOS (LIMPIEZA & ROPA)': 'Productos Líquidos',
            'PRODUCTOS PARA DILUIR': 'Productos para Diluir',
            'DILUIR': 'Productos para Diluir',
            'PAPELES': 'Papeles',
            'PAPELES & HIGIENE': 'Papeles',
            'PERFUMINAS': 'Textiles',
            'PERFUMINAS & TEXTILES': 'Textiles',
            'TEXTILES': 'Textiles',
            'PILETA': 'Pileta',
            'CLORO': 'Pileta',
            'CLORO & PILETAS': 'Pileta',
            'PLASTICO': 'Plásticos',
            'PLÁSTICO': 'Plásticos',
            'PLASTICOS': 'Plásticos',
            'PLÁSTICOS': 'Plásticos',
            'PLÁSTICOS & BAZAR': 'Plásticos',
            'SECADORES': 'Secadores',
            'SECADORES DE PISO': 'Secadores',
            'SUAVIZANTES': 'Productos Líquidos',
            'SUAVIZANTES PARA ROPA': 'Productos Líquidos',
            'TOALLITAS': 'Textiles',
            'TOALLITAS HÚMEDAS & PAÑOS': 'Textiles',
            'TOALLITAS HUMEDAS Y PAÑOS': 'Textiles',
            'TRAPO DE PISO': 'Textiles',
            'TRAPOS DE PISO & REJILLAS': 'Textiles',
            'CERA': 'Productos Líquidos',
            'CERAS & PISOS': 'Productos Líquidos',
            'CERAS & CUIDADO DE PISOS': 'Productos Líquidos'
        };

        const productosFormateados = (data || []).filter(p => p.name).map((p, idx) => {
            let cat = (p.category || '').trim();
            if (!cat || cat === 'General' || cat === 'Uncategorized' || cat.includes('SELECCIONA')) {
                cat = inferirCategoriaPorNombre(p.name);
            } else if (catMap[cat.toUpperCase()]) {
                cat = catMap[cat.toUpperCase()];
            } else {
                cat = inferirCategoriaPorNombre(p.name);
            }

            if (!CATEGORIAS_OFICIALES_32.includes(cat)) {
                cat = inferirCategoriaPorNombre(p.name);
            }

            return {
                id: p.id || `prod_${idx}`,
                sku: (p.sku || '').replace(/_ID\d+$/, ''),
                name: p.name,
                price: parseFloat(p.price || 0),
                regular_price: parseFloat(p.price || 0),
                category: cat,
                stock_status: p.stock_status || 'instock',
                status: p.status || 'publish'
            };
        });

        res.json({
            success: true,
            total: productosFormateados.length,
            categorias: CATEGORIAS_OFICIALES_32,
            productos: productosFormateados
        });
    } catch (err) {
        console.error('[CATALOGO PRECIOS ERROR]', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// 2. Guardar actualización masiva de precios en Supabase y refrescar memoria RAM de Dani
app.post('/api/crm/productos/actualizar-precios-masivo', requireCrmAuth, async (req, res) => {
    try {
        const { actualizaciones, operacion, metodo, valor, motivo, usuario } = req.body;

        if (!Array.isArray(actualizaciones) || actualizaciones.length === 0) {
            return res.status(400).json({ success: false, error: 'No se enviaron productos para actualizar.' });
        }

        let actualizadosCount = 0;
        const errores = [];

        // Procesar en lotes de 25 en paralelo para que sea ultra-rápido (de 15 seg a 1 seg)
        const BATCH_SIZE = 25;
        for (let i = 0; i < actualizaciones.length; i += BATCH_SIZE) {
            const batch = actualizaciones.slice(i, i + BATCH_SIZE);
            await Promise.all(batch.map(async (item) => {
                try {
                    const nuevoPrecio = parseFloat(item.precio_nuevo);
                    if (isNaN(nuevoPrecio) || nuevoPrecio < 0) return;

                    let updateQuery = supabase.from('dec_products').update({
                        price: nuevoPrecio,
                        updated_at: new Date().toISOString()
                    });

                    if (item.id && !String(item.id).startsWith('cache_')) {
                        updateQuery = updateQuery.eq('id', item.id);
                    } else if (item.sku) {
                        updateQuery = updateQuery.eq('sku', item.sku);
                    } else {
                        updateQuery = updateQuery.eq('name', item.name);
                    }

                    const { error: sbErr } = await updateQuery;
                    if (!sbErr) {
                        actualizadosCount++;
                    } else {
                        errores.push(`${item.name || item.sku}: ${sbErr.message}`);
                    }
                } catch (e) {
                    errores.push(`${item.name || item.sku}: ${e.message}`);
                }
            }));
        }

        // Refrescar memoria RAM inmediatamente para que Dani cotice con los nuevos precios en 0ms
        await refreshProductCatalog();
        revalidateWebCache();

        const descAuditoria = `Actualización Masiva de Precios: ${actualizadosCount} productos actualizados (${operacion || 'Aumento'} ${valor || ''}${metodo === 'porcentaje' ? '%' : '$'}). Motivo: ${motivo || 'Actualización de lista'}. Por: ${usuario || 'Administrador'}`;
        try {
            await supabase.from('auditoria_eventos').insert([{
                tipo_evento: 'ACTUALIZACION_PRECIOS_MASIVA',
                descripcion: descAuditoria,
                usuario_email: usuario || 'admin@quimicadec.com',
                metadata: { total_actualizados: actualizadosCount, operacion, metodo, valor }
            }]);
        } catch (_) {}

        console.log(`[PRECIOS MASIVOS] ✅ ${descAuditoria}`);

        res.json({
            success: true,
            actualizados: actualizadosCount,
            mensaje: `🎉 ¡Actualización exitosa! Se actualizaron los precios de ${actualizadosCount} productos en Supabase y el catálogo de la IA Dani.`,
            errores: errores.slice(0, 5)
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Química DEC CRM API escuchando en puerto ${PORT}`);
});

