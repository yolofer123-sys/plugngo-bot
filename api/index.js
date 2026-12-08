const express = require('express');
const axios   = require('axios');
const crypto  = require('crypto');
const { neon } = require('@neondatabase/serverless');
const { analizarConsumo, generarReporte, resumenCliente } = require('../lib/solar');
const { leerReciboPDF } = require('../lib/recibo');
const { generarCotizacionEVPDF, calcularCotizacionEV, generarFolio } = require('../lib/cotizacion');
const app     = express();

// Base de datos Neon (Postgres). Vercel inyecta DATABASE_URL al conectar
// la integración "Neon" al proyecto (también acepta POSTGRES_URL).
const DB_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;
if (!DB_URL) console.warn('⚠️  DATABASE_URL no está configurado — el bot no puede guardar estados');
const sql = DB_URL ? neon(DB_URL) : null;

// Crea las tablas la primera vez (una sola vez por instancia)
let tablasListas = null;
function asegurarTablas() {
    if (!sql) return Promise.reject(new Error('Sin DATABASE_URL'));
    if (!tablasListas) {
        tablasListas = (async () => {
            await sql`CREATE TABLE IF NOT EXISTS plugngo_estado (
                id     TEXT PRIMARY KEY,
                valor  JSONB NOT NULL,
                expira TIMESTAMPTZ NOT NULL)`;
            await sql`CREATE TABLE IF NOT EXISTS plugngo_msg (
                id     TEXT PRIMARY KEY,
                expira TIMESTAMPTZ NOT NULL)`;
        })().catch(e => { tablasListas = null; throw e; });
    }
    return tablasListas;
}

// Limpieza ocasional de filas vencidas (≈1 de cada 50 mensajes)
async function limpiarVencidos() {
    if (Math.random() > 0.02) return;
    try {
        await sql`DELETE FROM plugngo_estado WHERE expira < now()`;
        await sql`DELETE FROM plugngo_msg    WHERE expira < now()`;
    } catch (e) { console.error('Error limpiando vencidos:', e.message); }
}

// Guardamos el body crudo para poder verificar la firma de Meta
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

const {
    WHATSAPP_TOKEN,
    VERIFY_TOKEN,
    PHONE_NUMBER_ID,
    PERSONAL_NUMBERS,
    ADMIN_NUMBERS,
    APP_SECRET,                         // NUEVO: App Secret de tu app de Meta (verifica la firma)
    GRAPH_API_VERSION   = 'v25.0',      // NUEVO: versión de Graph API sin tocar código
    ALERT_TEMPLATE_NAME,                // NUEVO (opcional): plantilla de utilidad para alertas
    ALERT_TEMPLATE_LANG = 'es_MX',
    ALERTAS_PROGRESIVAS                 // NUEVO (opcional): "true" = alerta en cada paso
} = process.env;

const ALERTAS_CADA_PASO = ALERTAS_PROGRESIVAS === 'true';

// Normaliza número: quita +, espacios y guiones para comparar de forma segura
const normalizarNumero = n => (n ?? '').replace(/[\s+\-()]/g, '');

// Parse comma-separated env vars into arrays of normalized numbers
// (también aceptan BSUIDs si algún admin adopta username)
const PERSONAL_LIST = (PERSONAL_NUMBERS ?? process.env.PERSONAL_PHONE_NUMBER ?? '')
    .split(',').map(n => normalizarNumero(n)).filter(Boolean);

const ADMIN_LIST = (ADMIN_NUMBERS ?? process.env.ADMIN_NUMBER ?? '')
    .split(',').map(n => normalizarNumero(n)).filter(Boolean);

if (PERSONAL_LIST.length === 0) console.warn('⚠️  PERSONAL_NUMBERS no está configurado');
if (ADMIN_LIST.length   === 0) console.warn('⚠️  ADMIN_NUMBERS no está configurado');
if (!APP_SECRET)               console.warn('⚠️  APP_SECRET no está configurado — el webhook NO verifica firma');
if (!ALERT_TEMPLATE_NAME)      console.warn('⚠️  ALERT_TEMPLATE_NAME no está configurado — alertas fuera de 24 h no llegarán');

// Helpers de permisos
const esAdmin    = id => ADMIN_LIST.includes(normalizarNumero(id));
const esPersonal = id => PERSONAL_LIST.includes(normalizarNumero(id));

// ═══════════════════════════════════════════════════════════════
// IDENTIFICADORES  (teléfono o BSUID)
// Desde 2026, si un usuario adopta username, Meta puede mandar su
// BSUID en lugar del teléfono. Un teléfono son solo dígitos.
// ═══════════════════════════════════════════════════════════════
const esTelefono   = id => /^\d+$/.test(id ?? '');
const mostrar      = id => esTelefono(id) ? `+${id}` : id;
const destinatario = id => esTelefono(id) ? { to: id } : { recipient: id };

// ═══════════════════════════════════════════════════════════════
// SEGURIDAD — verificación de firma X-Hub-Signature-256
// ═══════════════════════════════════════════════════════════════
function firmaValida(req) {
    if (!APP_SECRET) return true; // modo compatibilidad: configura APP_SECRET cuanto antes
    const firma = req.get('x-hub-signature-256') ?? '';
    if (!firma.startsWith('sha256=') || !req.rawBody) return false;
    const esperada = 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(req.rawBody).digest('hex');
    const a = Buffer.from(firma);
    const b = Buffer.from(esperada);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Meta reintenta webhooks: evitamos procesar el mismo mensaje dos veces
async function yaProcesado(msgId) {
    if (!msgId) return false;
    try {
        await asegurarTablas();
        limpiarVencidos();
        // Si ya existe (y no ha vencido) no se inserta → ya se procesó
        const r = await sql`
            INSERT INTO plugngo_msg (id, expira) VALUES (${msgId}, now() + interval '24 hours')
            ON CONFLICT (id) DO UPDATE SET expira = EXCLUDED.expira
                WHERE plugngo_msg.expira < now()
            RETURNING id`;
        return r.length === 0;
    } catch (e) {
        console.error('Error dedup:', e.message);
        return false;
    }
}

// ═══════════════════════════════════════════════════════════════
// PERSISTENCIA DE ESTADOS  (Neon/Postgres, una fila por usuario con
// fecha de vencimiento: al vencer, el cliente vuelve al menú)
// ═══════════════════════════════════════════════════════════════

const TTL_FLUJO_SEG      = 30 * 60;               // 30 min → vuelve al menú
const TTL_ASESOR_SEG     = 24 * 60 * 60;          // 24 h   → libera modo asesor
const TTL_LEAD_HECHO_SEG = 14 * 24 * 60 * 60;     // 2 semanas → lead_hecho expira

const ttlDe = estado =>
    estado === 'asesor'     ? TTL_ASESOR_SEG :
    estado === 'lead_hecho' ? TTL_LEAD_HECHO_SEG :
                              TTL_FLUJO_SEG;

async function obtenerEstado(id) {
    try {
        await asegurarTablas();
        const r = await sql`SELECT valor FROM plugngo_estado WHERE id = ${id} AND expira > now()`;
        return r[0]?.valor ?? null;
    } catch (e) { console.error('Error cargando estado:', e.message); return null; }
}

async function guardarEstado(id, obj, { mantenerTTL = false } = {}) {
    try {
        await asegurarTablas();
        const valor = JSON.stringify({ ...obj, ultimaActividad: Date.now() });
        if (mantenerTTL) {
            await sql`UPDATE plugngo_estado SET valor = ${valor}::jsonb WHERE id = ${id}`;
        } else {
            const seg = ttlDe(obj.estado);
            await sql`
                INSERT INTO plugngo_estado (id, valor, expira)
                VALUES (${id}, ${valor}::jsonb, now() + make_interval(secs => ${seg}))
                ON CONFLICT (id) DO UPDATE SET valor = EXCLUDED.valor, expira = EXCLUDED.expira`;
        }
    } catch (e) { console.error('Error guardando estado:', e.message); }
}

async function setEstado(id, nuevoEstado, extras = {}) {
    await guardarEstado(id, { estado: nuevoEstado, ...extras });
}
async function setLeadHecho(id, flujo, datos, extras = {}) {
    await guardarEstado(id, { estado: 'lead_hecho', flujo, datos, leadHechoAt: Date.now(), ...extras });
}
async function resetEstado(id) {
    try { await asegurarTablas(); await sql`DELETE FROM plugngo_estado WHERE id = ${id}`; }
    catch (e) { console.error('Error borrando estado:', e.message); }
}
async function refrescarActividad(id, entrada) {
    // lead_hecho vence 14 días después de completarse, no se renueva con actividad
    await guardarEstado(id, entrada, { mantenerTTL: entrada.estado === 'lead_hecho' });
}

async function listarEstados() {
    await asegurarTablas();
    const r = await sql`SELECT id, valor FROM plugngo_estado WHERE expira > now() ORDER BY id`;
    return r.map(f => [f.id, f.valor]);
}

// ═══════════════════════════════════════════════════════════════
// FLUJOS PROGRESIVOS — definición de pasos
// ═══════════════════════════════════════════════════════════════

const PREGUNTAS_CARGADOR = [
    {
        estado: 'c1_marca',
        campo:  'marca',
        texto:
            "Vamos paso a paso para armar tu cotización.\n\n" +
            "1️⃣ de 4 — *¿Qué marca y modelo de auto eléctrico tienes?*\n" +
            "_(Ej: BYD Dolphin, Tesla Model 3, Geely Geometry C…)_\n\n" +
            "─────────────────\n" +
            "💡 Escribe *reiniciar* en cualquier momento para empezar de nuevo."
    },
    {
        estado: 'c2_voltaje',
        campo:  'voltaje',
        texto:
            "2️⃣ de 4 — *¿Qué tipo de instalación eléctrica tienes disponible?*\n\n" +
            "1️⃣ Tengo 220V (dos fases / línea de 220)\n" +
            "2️⃣ Solo tengo 127V (contactos normales)\n" +
            "3️⃣ No estoy seguro/a\n\n" +
            "_(Si no sabes, también puedes mandarnos una foto de tu medidor o recibo de luz y lo checamos nosotros.)_"
    },
    {
        estado: 'c3_metros',
        campo:  'metros',
        texto:
            "3️⃣ de 4 — *¿A cuántos metros aproximados está el tablero eléctrico del punto donde quieres instalar el cargador?*\n\n" +
            "_(Una estimación está bien, ej: \"unos 8 metros\" o \"enseguida del tablero electrico\".)_\n\n" +
            "Si es un caso especial (el tablero está muy lejos, en otro edificio, la instalación va subterránea, etc.), escribe *especial* y un asesor te cotiza directamente."
    },
    {
        estado: 'c4_ubicacion',
        campo:  'ubicacion',
        texto:
            "4️⃣ de 4 — *¿En qué ciudad y colonia será la instalación?*\n\n" +
            "_(Solo ciudad y colonia, sin dirección exacta por ahora.)_"
    }
];

const PREGUNTAS_PANELES = [
    {
        estado: 'p1_tipo',
        campo:  'tipo',
        texto:
            "Vamos a armar tu plan solar ☀️\n\n" +
            "1️⃣ de 2 — *¿Para qué tipo de propiedad es?*\n\n" +
            "🏠 Casa habitación\n" +
            "🏢 Negocio / local comercial\n" +
            "🌾 Rancho o campo\n\n" +
            "_(Escribe la opción que aplique.)_\n\n" +
            "─────────────────\n" +
            "💡 Escribe *reiniciar* en cualquier momento para empezar de nuevo."
    },
    {
        estado: 'p2_recibo',
        campo:  null,
        texto:
            "2️⃣ de 2 — *Mándame tu último recibo de luz* 📄\n\n" +
            "⚡ *Si me lo mandas en PDF, te doy tu plan solar al instante.* " +
            "Lo descargas gratis en *app.cfe.mx* (\"Consulta tu recibo\") o en la app *CFE Contigo*.\n\n" +
            "📸 ¿Lo tienes en papel? Mándame una foto y un asesor lo revisa.\n\n" +
            "_¿No lo tienes a la mano? Escribe *no tengo*._"
    },
    {
        estado: 'p3_bimestral',
        campo:  'bimestral',
        texto:
            "Sin problema 👍 *¿Cuánto pagas aproximadamente de luz al bimestre?*\n\n" +
            "_(Una estimación está bien, ej: \"como $2,000\" o \"entre 3 y 4 mil\".)_"
    }
];

// ═══════════════════════════════════════════════════════════════
// ALERTAS A ADMINS / PERSONALES
// Texto libre solo llega si el admin escribió al bot en las últimas
// 24 h. Si Meta responde 131047 (ventana cerrada), se manda la
// plantilla ALERT_TEMPLATE_NAME con el resumen en una sola línea.
// ═══════════════════════════════════════════════════════════════
const ERROR_VENTANA_CERRADA = 131047;

async function enviarPlantillaAlerta(num, texto) {
    // Los parámetros de plantilla no aceptan saltos de línea ni 4+ espacios seguidos
    const plano = texto
        .replace(/[*_`]/g, '')
        .replace(/\s*\n+\s*/g, ' | ')
        .replace(/ {4,}/g, ' ')
        .slice(0, 900);
    await hacerPeticionWA({
        messaging_product: 'whatsapp',
        ...destinatario(num),
        type: 'template',
        template: {
            name: ALERT_TEMPLATE_NAME,
            language: { code: ALERT_TEMPLATE_LANG },
            components: [{ type: 'body', parameters: [{ type: 'text', text: plano }] }]
        }
    });
}

async function enviarAlerta(num, texto) {
    try {
        await enviarTexto(num, texto);
    } catch (e) {
        if (e.code === ERROR_VENTANA_CERRADA && ALERT_TEMPLATE_NAME) {
            await enviarPlantillaAlerta(num, texto);
        } else {
            throw e;
        }
    }
}

async function difundir(lista, texto, etiqueta) {
    const resultados = await Promise.allSettled(lista.map(num => enviarAlerta(num, texto)));
    resultados.forEach((r, i) => {
        if (r.status === 'rejected') {
            console.error(`[ALERTA ${etiqueta}] No llegó a ${mostrar(lista[i])}: ${r.reason.message}`);
        }
    });
}

const enviarATodos       = texto => difundir(PERSONAL_LIST, texto, 'PERSONAL');
const enviarATodosAdmins = texto => difundir(ADMIN_LIST, texto, 'ADMIN');

// ═══════════════════════════════════════════════════════════════
// ALERTAS DE LEADS  (por defecto solo al completar el lead;
// ALERTAS_PROGRESIVAS=true para recibir una por paso)
// ═══════════════════════════════════════════════════════════════

async function alertarActualizacionCargador(from, datos, paso, nota = null) {
    if (!ALERTAS_CADA_PASO && paso !== 4) return;

    const emojis = ['', '🚗', '🔌', '📏', '📍'];
    const labels  = ['', 'Auto', 'Voltaje', 'Distancia tablero', 'Ubicación'];
    const valores = [datos.marca, datos.voltaje, datos.metros, datos.ubicacion];

    let msg = `${emojis[paso]} *Plug&Go — Lead Cargador* ⚡\n`;
    msg    += `📱 Cliente: ${mostrar(from)}\n`;
    msg    += `📋 Paso ${paso}/4: *${labels[paso]}* → "${valores[paso - 1]}"\n\n`;
    msg    += `📊 *Resumen:*\n`;
    if (datos.marca)     msg += `  🚗 Auto: ${datos.marca}\n`;
    if (datos.voltaje)   msg += `  🔌 Voltaje: ${datos.voltaje}\n`;
    if (datos.metros)    msg += `  📏 Metros: ${datos.metros}\n`;
    if (datos.ubicacion) msg += `  📍 Ubicación: ${datos.ubicacion}\n`;
    msg += lineaReferido(datos);
    if (paso === 4) {
        if (nota) msg += `\n${nota}\n`;
        msg += `\n✅ *LEAD COMPLETO* — Entra a Meta Business Suite.\n`;
        msg += `_Al terminar: *#liberar ${from}*_`;
    }
    await enviarATodos(msg);
}

// ═══════════════════════════════════════════════════════════════
// COTIZACIÓN EV EN PDF → se sube a WhatsApp y se manda como documento
// ═══════════════════════════════════════════════════════════════
async function subirMediaWA(buffer, mime, nombre) {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mime);
    form.append('file', new Blob([buffer], { type: mime }), nombre);
    const { data } = await axios.post(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/media`,
        form,
        { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } }
    );
    return data.id;
}

// 5216391234567 → "639 123 4567" (si no es número mexicano, se deja como viene)
function telefonoLegible(id) {
    const m = String(id).match(/^52(?:1)?(\d{3})(\d{3})(\d{4})$/);
    return m ? `${m[1]} ${m[2]} ${m[3]}` : mostrar(id);
}

// Regresa { total, folio } si se envió, o null si algo falló (el lead pasa a manual)
async function enviarCotizacionEV(from, datos) {
    try {
        const folio = generarFolio(from, new Date(), 'EV');
        const { pdf, total } = await generarCotizacionEVPDF({
            folio,
            fecha: new Date(),
            cliente: { telefono: telefonoLegible(from) },   // sin nombre → "A quien corresponda"
            datos,
            descuento: datos.codigoReferido ? DESCUENTO_REFERIDO : 0
        });
        const mediaId = await subirMediaWA(pdf, 'application/pdf', `Cotizacion_${folio}.pdf`);
        const documento = { id: mediaId, filename: `Cotización Plug&Go ${folio}.pdf` };

        await enviarTexto(from,
            "📍 ¡Listo, ya tengo todo!\n\n" +
            "Aquí está tu cotización para la instalación de tu cargador ⚡ " +
            "Un asesor se pondrá en contacto contigo para agendar la visita técnica."
        );
        await hacerPeticionWA({
            messaging_product: 'whatsapp', ...destinatario(from), type: 'document',
            document: { ...documento, caption: '📄 Cotización Plug&Go. Cualquier duda, escríbenos por aquí.' }
        });
        // Copia a los números personales
        await Promise.allSettled(PERSONAL_LIST.map(num => hacerPeticionWA({
            messaging_product: 'whatsapp', ...destinatario(num), type: 'document', document: documento
        })));
        return { total, folio };
    } catch (e) {
        console.error(`[COTIZACIÓN EV] No se pudo generar/enviar a ${mostrar(from)}:`, e.message);
        return null;
    }
}

// ═══════════════════════════════════════════════════════════════
// LEAD DE PANELES
// ═══════════════════════════════════════════════════════════════
async function alertarLeadPaneles(from, datos, completo = false) {
    if (!completo && !ALERTAS_CADA_PASO) return;

    let msg = `${completo ? '✅' : '☀️'} *Plug&Go — Lead Paneles* ☀️\n`;
    msg    += `📱 Cliente: ${mostrar(from)}\n\n`;
    msg    += `📊 *Resumen:*\n`;
    if (datos.tipo)              msg += `  🏠 Propiedad: ${datos.tipo}\n`;
    if (datos.bimestral)         msg += `  💰 Bimestral: ${datos.bimestral}\n`;
    if (datos.recibo)            msg += `  📄 Recibo: ${datos.recibo}\n`;
    if (datos.consumoMensualKwh) msg += `  ⚡ Consumo: ${datos.consumoMensualKwh} kWh/mes\n`;
    msg += lineaReferido(datos);
    if (completo) {
        if (datos.revisionManual) msg += `\n🔍 *REVISAR A MANO consumos y plan solar*\n`;
        msg += `\n✅ *LEAD COMPLETO* — Entra a Meta Business Suite.\n`;
        msg += `_Al terminar: *#liberar ${from}*_`;
    }
    await enviarATodos(msg);
}

// WhatsApp limita el texto a 4096 caracteres: partimos por líneas
function partirTexto(texto, max = 3900) {
    const partes = [];
    let actual = '';
    for (const linea of texto.split('\n')) {
        if ((actual + linea + '\n').length > max) { partes.push(actual); actual = ''; }
        actual += linea + '\n';
    }
    if (actual.trim()) partes.push(actual);
    return partes;
}

async function cerrarLeadPaneles(from, datos, { reporte = null, media = null, extras = {} } = {}) {
    await setLeadHecho(from, 'paneles', datos, extras);
    await alertarLeadPaneles(from, datos, true);
    if (reporte) {
        for (const parte of partirTexto(reporte)) await enviarATodos(parte);
    }
    // Reenviar el recibo original a los números personales
    if (media) {
        await Promise.allSettled(PERSONAL_LIST.map(num => hacerPeticionWA({
            messaging_product: 'whatsapp',
            ...destinatario(num),
            type: media.tipo,
            [media.tipo]: { id: media.id, ...(media.tipo === 'document' && { filename: `recibo_${from}.pdf` }) }
        })));
    }
}

const RE_NO_TENGO = /no\s*(lo\s*)?(tengo|traigo|encuentro|hallo)|no\s*s[eé]\s*d[oó]nde/i;

// PDF → lectura por reglas → plan al instante (o revisión manual si no se pudo)
async function manejarPDFRecibo(from, datos, mediaId) {
    let r;
    try { r = await leerReciboPDF(mediaId); }
    catch (e) { r = { ok: false, errores: [e.message], historial: [] }; }

    const consumo = r.ok ? analizarConsumo(r.historial) : null;
    const media   = { tipo: 'document', id: mediaId };

    if (consumo) {
        const datosFinal = {
            ...datos,
            recibo: `PDF leído ✅ (${r.historial.length} periodos)`,
            consumoMensualKwh: consumo.mensualRealKwh,
            revisionManual: false
        };
        await enviarTexto(from, resumenCliente(consumo));
        let reporte = generarReporte(r, consumo);
        if (r.errores.length) reporte += `\n📝 Avisos de lectura: ${r.errores.join('; ')}`;
        await cerrarLeadPaneles(from, datosFinal, { reporte, media });
    } else {
        console.warn(`[RECIBO] PDF no legible de ${mostrar(from)}: ${r.errores.join('; ')}`);
        const datosFinal = {
            ...datos,
            recibo: `PDF no legible (${r.errores.join('; ') || 'sin datos'})`,
            revisionManual: true
        };
        await enviarTexto(from,
            "📄✅ ¡Recibido! Un asesor revisará tu recibo y te mandará tu plan solar y cotización *en breve* por este chat ☀️"
        );
        await cerrarLeadPaneles(from, datosFinal, { media });
    }
}

// Foto → lead directo a revisión manual (sin pedir nada más)
async function manejarFotoRecibo(from, datos, tipo, mediaId) {
    const datosFinal = { ...datos, recibo: 'Foto 📸 (revisar a mano)', revisionManual: true };
    await enviarTexto(from,
        "📸✅ ¡Recibido! Un asesor revisará tu recibo y te mandará tu plan solar y cotización *en breve* por este chat ☀️\n\n" +
        "_Si tienes la parte de atrás del recibo (la del consumo histórico), mándala también 🙏_"
    );
    // yaAvisadoLeadHecho: la foto del reverso se reenvía a los admins sin repetir el aviso
    await cerrarLeadPaneles(from, datosFinal, { media: { tipo, id: mediaId }, extras: { yaAvisadoLeadHecho: true } });
}

// ═══════════════════════════════════════════════════════════════
// COMANDOS ADMIN (desde CUALQUIER número en ADMIN_NUMBERS)
// ═══════════════════════════════════════════════════════════════
const COMANDO_LIBERAR = '#liberar';
const COMANDO_LISTAR  = '#listar';
const COMANDOS_AYUDA  = ['#help', '#ayuda', '#comandos'];

const TEXTO_AYUDA_ADMIN =
    "🛠️ *Comandos de administrador*\n\n" +
    "📋 *#listar*\n" +
    "Muestra los clientes activos y en qué paso van.\n\n" +
    "🔓 *#liberar 52XXXXXXXXXX*\n" +
    "Saca al cliente del modo asesor o de lead hecho para que el bot lo vuelva a atender.\n\n" +
    "💬 *Responder con texto a un cliente:*\n" +
    "#52XXXXXXXXXX\n" +
    "Tu mensaje aquí\n" +
    "_(el número en la primera línea, el mensaje en las siguientes)_\n\n" +
    "🖼️ *Mandar imagen o PDF a un cliente:*\n" +
    "Adjunta el archivo y en el caption pon: #52XXXXXXXXXX texto opcional\n\n" +
    "❓ *#help* (o *#ayuda*)\n" +
    "Muestra esta lista.";

// `from` = el admin que mandó el comando; le respondemos a él directamente.
async function manejarComandoAdmin(texto, from, res) {
    if (COMANDOS_AYUDA.includes(texto.toLowerCase())) {
        await enviarTexto(from, TEXTO_AYUDA_ADMIN);
        return res.sendStatus(200);
    }
    if (texto.startsWith(COMANDO_LIBERAR)) {
        const num = normalizarNumero(texto.replace(COMANDO_LIBERAR, ''));
        if (num && await obtenerEstado(num)) {
            await resetEstado(num);
            await enviarTexto(from, `✅ Estado liberado para ${mostrar(num)}. El bot lo atenderá de nuevo.`);
        } else {
            await enviarTexto(from, `⚠️ No encontré al cliente ${mostrar(num)} con estado activo.`);
        }
        return res.sendStatus(200);
    }
    if (texto === COMANDO_LISTAR) {
        const lista = (await listarEstados())
            .map(([k, v]) => `${mostrar(k)} → ${v.estado}${v.flujo ? ` (${v.flujo})` : ''}`)
            .join('\n');
        await enviarTexto(from,
            lista ? `📋 Clientes activos:\n${lista}` : '✅ No hay clientes con estado activo.'
        );
        return res.sendStatus(200);
    }
    return null;
}

// ═══════════════════════════════════════════════════════════════
// KEYWORDS MENÚ
// ═══════════════════════════════════════════════════════════════
// Normaliza: minúsculas, sin acentos ni signos (¡!¿?.,)
const normalizarTexto = t => (t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[¡!¿?.,]/g, '').replace(/\s+/g, ' ').trim();

const KEYWORDS_MENU = ['menu','inicio','hola','hi','hello','start','empezar','volver','regresar','0'];
const esKeywordMenu = txt => KEYWORDS_MENU.includes(normalizarTexto(txt));

// Reinicio: funciona en CUALQUIER momento, incluso con lead hecho o en modo asesor
const KEYWORDS_REINICIO = [
    'reiniciar','reinicia','reinicio','reset','empezar de nuevo','comenzar de nuevo',
    'volver a empezar','volver a cotizar','cotizar de nuevo','nueva cotizacion','otra cotizacion',
    'reiniciar cotizacion','reiniciar cuestionario'
];
const esKeywordReinicio = txt => KEYWORDS_REINICIO.includes(normalizarTexto(txt));

const RE_SI = /^(si|sip|simon|claro|asi es|correcto|yes|s)$/;
const RE_NO = /^(no|nop|nel|ninguno|ninguna|n)$/;
const RE_SIN_CODIGO = /no\s*(lo\s*)?(tengo|se|me\s*acuerdo|recuerdo)|omitir|saltar|ninguno/;

// ═══════════════════════════════════════════════════════════════
// REFERIDOS — se pregunta antes de cada cuestionario.
// El código NO se valida: se guarda tal cual para revisarlo a mano.
// ═══════════════════════════════════════════════════════════════
const DESCUENTO_REFERIDO = 500;

function lineaReferido(datos) {
    if (datos.codigoReferido) return `  🎁 Referido: *${datos.codigoReferido}* (−$${DESCUENTO_REFERIDO} sobre subtotal)\n`;
    if (datos.referido === 'Sí, sin código') return `  🎁 Referido: dijo que sí, pero sin código\n`;
    if (datos.referido === 'No') return `  🎁 Referido: No\n`;
    return '';
}

const primeraPregunta = flujo => flujo === 'paneles' ? PREGUNTAS_PANELES[0] : PREGUNTAS_CARGADOR[0];

// Paso 0: ¿vienes de agencia / recomendación?
async function iniciarFlujo(from, flujo, extras = {}) {
    await setEstado(from, 'r1_referido', { datos: {}, flujo, ...extras });
    await enviarPreguntaReferido(from);
}

// Arranca el cuestionario real (después de la pregunta de referido)
async function comenzarCuestionario(from, flujo, datos) {
    const paso = primeraPregunta(flujo);
    await setEstado(from, paso.estado, { datos, flujo });
    await enviarPregunta(from, paso.texto);
}

async function reiniciarCliente(from, estadoPrevio) {
    await resetEstado(from);
    if (estadoPrevio === 'asesor' || estadoPrevio === 'lead_hecho') {
        await enviarATodosAdmins(
            `🔄 *Cliente reinició el bot*\n📱 ${mostrar(from)}\n` +
            `_Estaba en: ${estadoPrevio}. El bot lo vuelve a atender._`
        );
    }
    await enviarTexto(from, "🔄 Listo, empezamos de nuevo.");
    await enviarMenuPrincipal(from);
}

// ═══════════════════════════════════════════════════════════════
// WEBHOOK GET
// ═══════════════════════════════════════════════════════════════
app.get('/', (req, res) => res.send('🔌 Plug n Go Bot v5.3 activo (multi-admin, referidos, Neon).'));

app.get('/webhook', (req, res) => {
    const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
    if (mode === 'subscribe' && token === VERIFY_TOKEN) return res.status(200).send(challenge);
    res.sendStatus(403);
});

// ═══════════════════════════════════════════════════════════════
// WEBHOOK POST
// ═══════════════════════════════════════════════════════════════
app.post('/webhook', async (req, res) => {
    if (!firmaValida(req)) {
        console.warn('[SEGURIDAD] Webhook rechazado: firma inválida');
        return res.sendStatus(401);
    }

    try {
        const body = req.body;
        if (!body.object) return res.sendStatus(404);

        const value   = body.entry?.[0]?.changes?.[0]?.value;
        const message = value?.messages?.[0];
        if (!message) return res.sendStatus(200);

        if (await yaProcesado(message.id)) return res.sendStatus(200);

        // Teléfono si Meta lo incluye; si el usuario usa username, su BSUID
        const contacto = value.contacts?.[0];
        const from     = contacto?.wa_id || message.from;

        // ══════════════════════════════════════════════════════════
        // MICRO-CRM — se ejecuta si el mensaje viene de CUALQUIER admin
        // ══════════════════════════════════════════════════════════
        if (esAdmin(from) || esAdmin(message.from) || esAdmin(contacto?.user_id)) {

            if (message.type === 'text') {
                const textoAdmin = message.text.body.trim();

                const resultadoComando = await manejarComandoAdmin(textoAdmin, from, res);
                if (resultadoComando !== null) return resultadoComando;

                // ── RELAY DE TEXTO: "#52XXXXXXXXXX\nMensaje aquí" ──
                if (textoAdmin.startsWith('#')) {
                    const saltoLinea = textoAdmin.indexOf('\n');

                    if (saltoLinea === -1) {
                        await enviarTexto(from,
                            "⚠️ Formato incorrecto. Usa:\n\n" +
                            "*#52XXXXXXXXXX*\n" +
                            "Tu mensaje aquí\n\n" +
                            "_El número va en la primera línea, el mensaje en las siguientes._"
                        );
                        return res.sendStatus(200);
                    }

                    const numeroDestino = normalizarNumero(textoAdmin.slice(1, saltoLinea));
                    const mensajeRelay  = textoAdmin.slice(saltoLinea + 1).trim();

                    if (!numeroDestino || !mensajeRelay) {
                        await enviarTexto(from, "⚠️ No pude leer el número o el mensaje. Verifica el formato.");
                        return res.sendStatus(200);
                    }

                    try {
                        await enviarTexto(numeroDestino, mensajeRelay);
                        await enviarTexto(from, `✅ Mensaje enviado a ${mostrar(numeroDestino)}`);
                        console.log(`[RELAY TEXTO] Admin (${mostrar(from)}) → ${mostrar(numeroDestino)}`);
                    } catch (e) {
                        await enviarTexto(from, mensajeErrorRelay(numeroDestino, e));
                    }
                    return res.sendStatus(200);
                }
            }

            // ── RELAY DE IMAGEN / DOCUMENTO: caption debe comenzar con "#52..." ──
            if (message.type === 'image' || message.type === 'document') {
                const tipo     = message.type;
                const media    = message[tipo] ?? {};
                const caption  = (media.caption ?? '').trim();
                const filename = media.filename ?? 'documento';

                if (caption.startsWith('#')) {
                    const primeraLinea  = caption.split(/\s|\n/)[0];
                    const numeroDestino = normalizarNumero(primeraLinea.slice(1));
                    const textoExtra    = caption.slice(primeraLinea.length).trim();

                    try {
                        await hacerPeticionWA({
                            messaging_product: "whatsapp",
                            ...destinatario(numeroDestino),
                            type: tipo,
                            [tipo]: {
                                id: media.id,
                                ...(tipo === 'document' && { filename }),
                                ...(textoExtra && { caption: textoExtra })
                            }
                        });
                        const que = tipo === 'image' ? 'Imagen' : `Documento "${filename}"`;
                        await enviarTexto(from, `✅ ${que} enviado a ${mostrar(numeroDestino)}`);
                        console.log(`[RELAY ${tipo.toUpperCase()}] Admin (${mostrar(from)}) → ${mostrar(numeroDestino)} | media_id: ${media.id}`);
                    } catch (e) {
                        await enviarTexto(from, mensajeErrorRelay(numeroDestino, e));
                    }
                } else if (tipo === 'image') {
                    await enviarTexto(from,
                        "📸 Para reenviar una imagen a un cliente, pon el número en el *caption* de la foto:\n\n" +
                        "_Ejemplo:_ `#52XXXXXXXXXX Aquí tu cotización`"
                    );
                } else {
                    await enviarTexto(from,
                        "📄 Para reenviar un PDF/documento a un cliente, pon el número en el *caption* del archivo:\n\n" +
                        "_Ejemplo:_ `#52XXXXXXXXXX Cotización adjunta`"
                    );
                }
                return res.sendStatus(200);
            }

            // Cualquier otro tipo desde admin (audio, video, sticker) → ignorar
            return res.sendStatus(200);
        }
        // ══════════════════════════════════════════════════════════
        // FIN MICRO-CRM — a partir de aquí solo llegan clientes
        // ══════════════════════════════════════════════════════════

        const entrada      = await obtenerEstado(from);
        const estadoActual = entrada?.estado ?? null;
        const datos        = entrada?.datos  ?? {};

        // ── REINICIO: palabra clave o botón 🔄, en cualquier estado ──
        const pidioReinicio =
            (message.type === 'text' && esKeywordReinicio(message.text.body)) ||
            (message.type === 'interactive' && message.interactive?.button_reply?.id === 'btn_reiniciar');
        if (pidioReinicio) {
            await reiniciarCliente(from, estadoActual);
            return res.sendStatus(200);
        }

        // ── Modo asesor: bot mudo + forward a TODOS los admins ──
        if (estadoActual === 'asesor') {
            await refrescarActividad(from, entrada);
            console.log(`[ASESOR] Forwardeando mensaje de ${mostrar(from)} a admins`);
            await forwardMensajeCliente(from, message, 'asesor');
            return res.sendStatus(200);
        }

        // ── Lead hecho: avisar al cliente (solo 1 vez) + forward a TODOS los admins ──
        if (estadoActual === 'lead_hecho') {
            // Lead de paneles pendiente de revisión que después manda su PDF → plan al instante
            if (entrada.flujo === 'paneles' && entrada.datos?.revisionManual &&
                message.type === 'document' && message.document?.mime_type === 'application/pdf') {
                await manejarPDFRecibo(from, entrada.datos, message.document.id);
                return res.sendStatus(200);
            }

            const yaAvisado = entrada?.yaAvisadoLeadHecho ?? false;
            await guardarEstado(from, { ...entrada, yaAvisadoLeadHecho: true }, { mantenerTTL: true });
            if (!yaAvisado) {
                await enviarTexto(from,
                    "Tu solicitud ya está en proceso 👍\n\n" +
                    "Un asesor de Plug&Go se pondrá en contacto contigo en breve por este mismo chat.\n\n" +
                    "_Si tienes alguna duda urgente, responde aquí y te atendemos._\n\n" +
                    "🔄 ¿Quieres hacer otra cotización? Escribe *reiniciar*."
                );
            }
            await forwardMensajeCliente(from, message, 'lead_hecho');
            return res.sendStatus(200);
        }

        // ════════════════════════════════════════
        // BOTONES INTERACTIVOS
        // ════════════════════════════════════════
        if (message.type === 'interactive') {
            const interactiveData = message.interactive;

            if (interactiveData?.button_reply) {
                const botonID = interactiveData.button_reply.id;

                if (botonID === 'btn_paneles') {
                    await iniciarFlujo(from, 'paneles');

                } else if (botonID === 'btn_cargador') {
                    await iniciarFlujo(from, 'cargador');

                } else if (botonID === 'btn_ref_si' && estadoActual === 'r1_referido') {
                    await setEstado(from, 'r2_codigo', { datos: { ...datos, referido: 'Sí' }, flujo: entrada.flujo });
                    await enviarPregunta(from, TEXTO_PEDIR_CODIGO);

                } else if (botonID === 'btn_ref_no' && estadoActual === 'r1_referido') {
                    await comenzarCuestionario(from, entrada.flujo, { ...datos, referido: 'No' });

                } else if (['btn_220v', 'btn_127v', 'btn_nosabe_voltaje'].includes(botonID)) {
                    const voltajeMap = {
                        'btn_220v': '220V (dos fases)',
                        'btn_127v': '127V (contactos normales)'
                    };

                    if (botonID === 'btn_nosabe_voltaje') {
                        await setEstado(from, 'c2b_foto_voltaje', { datos, flujo: 'cargador' });
                        await enviarTexto(from,
                            "Sin problema, te ayudamos a saberlo 🔍\n\n" +
                            "Puedes enviarnos cualquiera de estas opciones:\n\n" +
                            "📸 *Foto de tu medidor de luz* (la caja gris afuera de tu casa)\n" +
                            "📄 *Foto de tu recibo de luz* reciente\n" +
                            "⏭️ Escribe *omitir* y un asesor lo evalúa en la visita técnica"
                        );
                    } else {
                        const nuevosDatos = { ...datos, voltaje: voltajeMap[botonID] };
                        await setEstado(from, 'c3_metros', { datos: nuevosDatos, flujo: 'cargador' });
                        await alertarActualizacionCargador(from, nuevosDatos, 2);
                        await enviarPregunta(from, PREGUNTAS_CARGADOR[2].texto);
                    }

                } else {
                    await enviarMenuPrincipal(from);
                }
            }

        // ════════════════════════════════════════
        // IMAGEN
        // ════════════════════════════════════════
        } else if (message.type === 'image') {

            if (estadoActual === 'c2_voltaje') {
                const nuevosDatos = { ...datos, voltaje: 'Foto de medidor enviada' };
                await setEstado(from, 'c3_metros', { datos: nuevosDatos, flujo: 'cargador' });
                await alertarActualizacionCargador(from, nuevosDatos, 2);
                await enviarPregunta(from,
                    "📸 ¡Recibida! Nuestro equipo revisará tu instalación con la foto.\n\n" +
                    PREGUNTAS_CARGADOR[2].texto
                );

            } else if (estadoActual === 'c2b_foto_voltaje') {
                const nuevosDatos = { ...datos, voltaje: 'Foto enviada — pendiente revisión' };
                await setEstado(from, 'c3_metros', { datos: nuevosDatos, flujo: 'cargador' });
                await alertarActualizacionCargador(from, nuevosDatos, 2);
                await enviarPregunta(from,
                    "📸 ¡Listo, imagen recibida! Nuestro equipo la revisará y te dirá qué tipo de instalación tienes.\n\n" +
                    PREGUNTAS_CARGADOR[2].texto
                );

            } else if (estadoActual === 'p2_recibo') {
                await manejarFotoRecibo(from, datos, 'image', message.image.id);

            } else if (estadoActual === 'r1_referido') {
                await enviarPreguntaReferido(from);

            } else if (estadoActual === 'r2_codigo') {
                await enviarPregunta(from, TEXTO_PEDIR_CODIGO);


            } else if (estadoActual && estadoActual.startsWith('p')) {
                const pasoActual = PREGUNTAS_PANELES.find(p => p.estado === estadoActual);
                await enviarTexto(from,
                    "📸 Recibí tu imagen, pero aún necesito que respondas la pregunta anterior.\n\n" +
                    (pasoActual ? pasoActual.texto : "💡 Escribe *menú* para reiniciar.")
                );

            } else {
                await enviarTexto(from,
                    "Recibí tu imagen 📸, pero no sé en qué te puedo ayudar en este momento.\n\n" +
                    "Escribe *menú* para volver al inicio."
                );
            }

        // ════════════════════════════════════════
        // TEXTO
        // ════════════════════════════════════════
        } else if (message.type === 'text') {
            const textoCliente = message.text.body.trim();

            if (esKeywordMenu(textoCliente)) {
                await resetEstado(from);
                await enviarMenuPrincipal(from);
                return res.sendStatus(200);
            }

            // ── Primer mensaje sobre cargadores (o desde un anuncio de cargadores) → directo al flujo ──
            if (!estadoActual) {
                const txt        = textoCliente.toLowerCase();
                const ref        = message.referral;   // Meta lo incluye si el cliente viene de un anuncio
                const textoRef   = `${ref?.headline ?? ''} ${ref?.body ?? ''}`.toLowerCase();
                const hablaPanel = /panel|solar/.test(txt) || /panel|solar/.test(textoRef);
                const hablaCarga = /cargador|cargar|carga|auto el[eé]ctrico|\bev\b/.test(txt) ||
                                   /cargador|auto el[eé]ctrico|\bev\b/.test(textoRef);

                if (hablaCarga && !hablaPanel) {
                    await enviarTexto(from,
                        "¡Hola! Soy el asistente de *Plug&Go* ⚡ Te ayudo a cotizar la instalación de tu cargador."
                    );
                    await iniciarFlujo(from, 'cargador', { origen: ref ? 'anuncio' : 'directo' });
                    return res.sendStatus(200);
                }
            }

            if (!estadoActual && textoCliente.length < 2) {
                await enviarTexto(from,
                    "No entendí ese mensaje 😅\n\n" +
                    "Escribe *menú* para volver al inicio."
                );
                return res.sendStatus(200);
            }

            if (estadoActual === 'r1_referido') {
                const txt = normalizarTexto(textoCliente);
                if (RE_SI.test(txt)) {
                    await setEstado(from, 'r2_codigo', { datos: { ...datos, referido: 'Sí' }, flujo: entrada.flujo });
                    await enviarPregunta(from, TEXTO_PEDIR_CODIGO);
                } else if (RE_NO.test(txt)) {
                    await comenzarCuestionario(from, entrada.flujo, { ...datos, referido: 'No' });
                } else {
                    await enviarTexto(from, "Responde *sí* o *no* con los botones 👇");
                    await enviarPreguntaReferido(from);
                }

            } else if (estadoActual === 'r2_codigo') {
                const txt = normalizarTexto(textoCliente);
                if (RE_SIN_CODIGO.test(txt)) {
                    await enviarTexto(from, "Sin problema 👍 Si después lo encuentras, mándaselo al asesor por este chat.");
                    await comenzarCuestionario(from, entrada.flujo, { ...datos, referido: 'Sí, sin código' });
                } else {
                    const codigo = textoCliente.slice(0, 60);
                    await enviarTexto(from,
                        `🎁 ¡Listo! Registramos tu código *${codigo}*.\n\n` +
                        `Tienes una oferta de *$${DESCUENTO_REFERIDO} de descuento sobre el subtotal* por tu referido. ` +
                        `Se aplica en tu cotización.`
                    );
                    await comenzarCuestionario(from, entrada.flujo, { ...datos, codigoReferido: codigo });
                }

            } else if (estadoActual === 'c2_voltaje') {
                const txt = textoCliente.toLowerCase();
                let voltajeDetectado = textoCliente;
                if (txt.includes('220') || txt.includes('dos fases') || txt.includes('bifasico') || txt.includes('bifásico')) {
                    voltajeDetectado = '220V (dos fases)';
                } else if (txt.includes('127') || txt.includes('110') || txt.includes('normal') || txt.includes('contacto')) {
                    voltajeDetectado = '127V (contactos normales)';
                } else if (/segur|no s[eé]|nose|ni idea/.test(txt)) {
                    voltajeDetectado = 'No sabe / necesita revisión';
                }
                const nuevosDatos = { ...datos, voltaje: voltajeDetectado };
                await setEstado(from, 'c3_metros', { datos: nuevosDatos, flujo: 'cargador' });
                await alertarActualizacionCargador(from, nuevosDatos, 2);
                await enviarPregunta(from, PREGUNTAS_CARGADOR[2].texto);

            } else if (estadoActual === 'c2b_foto_voltaje') {
                const txt = textoCliente.toLowerCase();
                let voltaje = 'Por evaluar en visita técnica';
                if (txt.includes('omitir') || txt.includes('saltar') || txt.includes('después') || txt.includes('despues')) {
                    voltaje = 'Por evaluar en visita técnica';
                } else if (txt.includes('220') || txt.includes('dos fases')) {
                    voltaje = '220V (dos fases)';
                } else if (txt.includes('127') || txt.includes('110')) {
                    voltaje = '127V (contactos normales)';
                } else {
                    await enviarTexto(from,
                        "Para continuar puedes:\n\n" +
                        "📸 Mandarnos una *foto de tu medidor* o *recibo de luz*\n" +
                        "⏭️ Escribir *omitir* y un asesor lo evalúa en la visita"
                    );
                    return res.sendStatus(200);
                }
                const nuevosDatos = { ...datos, voltaje };
                await setEstado(from, 'c3_metros', { datos: nuevosDatos, flujo: 'cargador' });
                await alertarActualizacionCargador(from, nuevosDatos, 2);
                await enviarPregunta(from, PREGUNTAS_CARGADOR[2].texto);

            } else if (estadoActual === 'c1_marca') {
                const nuevosDatos = { ...datos, marca: textoCliente };
                await setEstado(from, 'c2_voltaje', { datos: nuevosDatos, flujo: 'cargador' });
                await alertarActualizacionCargador(from, nuevosDatos, 1);
                await enviarBotonesVoltaje(from);

            } else if (estadoActual === 'c3_metros') {
                const especial = /especial/i.test(textoCliente);
                const nuevosDatos = especial
                    ? { ...datos, metros: 'Caso especial', casoEspecial: true }
                    : { ...datos, metros: textoCliente };
                await setEstado(from, 'c4_ubicacion', { datos: nuevosDatos, flujo: 'cargador' });
                await alertarActualizacionCargador(from, nuevosDatos, 3);
                await enviarPregunta(from, PREGUNTAS_CARGADOR[3].texto);

            } else if (estadoActual === 'c4_ubicacion') {
                const datosFinal = { ...datos, ubicacion: textoCliente };
                await setLeadHecho(from, 'cargador', datosFinal);
                const cot = calcularCotizacionEV(datosFinal);
                const enviada = cot.automatica ? await enviarCotizacionEV(from, datosFinal) : null;
                if (enviada) {
                    await alertarActualizacionCargador(from, datosFinal, 4,
                        `📄 Cotización enviada al cliente: *$${enviada.total.toLocaleString('es-MX')}* (folio ${enviada.folio})`);
                } else {
                    await enviarTexto(from,
                        "📍 ¡Listo, ya tengo todo!\n\n" +
                        "Un asesor revisará tu información y te enviará la cotización de tu cargador para EV *en breve* ⚡\n\n" +
                        "_¡Gracias por confiar en Plug&Go!_"
                    );
                    await alertarActualizacionCargador(from, datosFinal, 4,
                        `🔍 *COTIZAR A MANO*: ${cot.motivoManual ?? 'no se pudo generar el PDF'}`);
                }

            } else if (estadoActual === 'p1_tipo') {
                const nuevosDatos = { ...datos, tipo: textoCliente };
                await setEstado(from, 'p2_recibo', { datos: nuevosDatos, flujo: 'paneles' });
                await alertarLeadPaneles(from, nuevosDatos);
                await enviarPregunta(from, PREGUNTAS_PANELES[1].texto);

            } else if (estadoActual === 'p2_recibo') {
                if (RE_NO_TENGO.test(textoCliente)) {
                    await setEstado(from, 'p3_bimestral', { datos, flujo: 'paneles' });
                    await enviarPregunta(from, PREGUNTAS_PANELES[2].texto);
                } else {
                    await enviarTexto(from,
                        "Para armar tu plan necesito tu *recibo de luz* 📄 (PDF o foto).\n\n" +
                        "_Si no lo tienes a la mano, escribe *no tengo*._"
                    );
                }

            } else if (estadoActual === 'p3_bimestral') {
                const datosFinal = {
                    ...datos,
                    bimestral: textoCliente,
                    recibo: 'No lo tenía a la mano',
                    revisionManual: true
                };
                await enviarTexto(from,
                    "¡Gracias! 🙌 Un asesor te contactará *en breve* por este chat con tu plan y cotización.\n\n" +
                    "_Si después encuentras tu recibo, mándalo aquí en PDF y te doy tu plan al instante ⚡_"
                );
                await cerrarLeadPaneles(from, datosFinal);


            } else {
                await enviarMenuPrincipal(from);
            }

        // ════════════════════════════════════════
        // DOCUMENTO (PDF o imagen del recibo)
        // ════════════════════════════════════════
        } else if (message.type === 'document' && estadoActual === 'p2_recibo') {
            const mime = message.document?.mime_type ?? '';
            if (mime === 'application/pdf') {
                await manejarPDFRecibo(from, datos, message.document.id);
            } else if (mime.startsWith('image/')) {
                await manejarFotoRecibo(from, datos, 'document', message.document.id);
            } else {
                await enviarTexto(from, "Ese archivo no lo puedo leer 😅 Mándame el recibo en *PDF* o como *foto*.");
            }


        // ════════════════════════════════════════
        // AUDIO, VIDEO, STICKER, DOCUMENTO, ETC.
        // ════════════════════════════════════════
        } else {
            console.log(`[TIPO NO MANEJADO] ${message.type} de ${mostrar(from)}`);
            await enviarTexto(from,
                "Por el momento solo proceso texto e imágenes 😊\n\n" +
                "Escribe *menú* para volver al inicio."
            );
        }

        res.sendStatus(200);

    } catch (error) {
        console.error('Error en webhook:', error);
        res.sendStatus(200);
    }
});

function mensajeErrorRelay(destino, e) {
    if (e.code === ERROR_VENTANA_CERRADA) {
        return `❌ No se envió a ${mostrar(destino)}: pasaron más de 24 h desde su último mensaje. ` +
               `Solo se le puede escribir con una plantilla aprobada.`;
    }
    return `❌ Error al enviar a ${mostrar(destino)}: ${e.message}`;
}

// ═══════════════════════════════════════════════════════════════
// FORWARD DE MENSAJES DE CLIENTES A TODOS LOS ADMINS
// ═══════════════════════════════════════════════════════════════
async function forwardMensajeCliente(from, message, contexto) {
    const etiqueta = contexto === 'asesor' ? '🔵 *Conversación activa*' : '🟡 *Lead en proceso*';

    let preview = '';
    let mediaPayload = null;

    if (message.type === 'text') {
        preview = `💬 _"${message.text.body}"_`;

    } else if (message.type === 'image') {
        preview = '🖼️ _[El cliente mandó una imagen]_';
        mediaPayload = { type: 'image', id: message.image?.id, caption: message.image?.caption ?? '' };

    } else if (message.type === 'document') {
        const fname = message.document?.filename ?? 'documento';
        preview = `📄 _[El cliente mandó un archivo: ${fname}]_`;
        mediaPayload = { type: 'document', id: message.document?.id, filename: fname, caption: message.document?.caption ?? '' };

    } else if (message.type === 'audio' || message.type === 'voice') {
        preview = '🎤 _[El cliente mandó un audio]_';

    } else if (message.type === 'video') {
        preview = '🎥 _[El cliente mandó un video]_';
        mediaPayload = { type: 'video', id: message.video?.id, caption: message.video?.caption ?? '' };

    } else if (message.type === 'sticker') {
        preview = '🃏 _[El cliente mandó un sticker]_';

    } else {
        preview = `❓ _[Tipo de mensaje: ${message.type}]_`;
    }

    const notif =
        `${etiqueta}\n` +
        `📱 Cliente: ${mostrar(from)}\n\n` +
        `${preview}\n\n` +
        `─────────────────\n` +
        `↩️ *Para responderle con texto:*\n` +
        `#${from}\n` +
        `Tu respuesta aquí\n\n` +
        `↩️ *Para imagen/PDF:* adjunta el archivo y pon en el caption:\n` +
        `\`#${from} texto opcional\``;

    await enviarATodosAdmins(notif);

    // La media solo llega si el admin tiene la ventana de 24 h abierta
    if (mediaPayload) {
        const resultados = await Promise.allSettled(ADMIN_LIST.map(num => hacerPeticionWA({
            messaging_product: "whatsapp",
            ...destinatario(num),
            type: mediaPayload.type,
            [mediaPayload.type]: {
                id: mediaPayload.id,
                ...(mediaPayload.caption  && { caption:  mediaPayload.caption }),
                ...(mediaPayload.filename && { filename: mediaPayload.filename })
            }
        })));
        resultados.forEach((r, i) => {
            if (r.status === 'rejected') {
                console.error(`[FORWARD MEDIA] No llegó a ${mostrar(ADMIN_LIST[i])}: ${r.reason.message}`);
            }
        });
    }
}

// ═══════════════════════════════════════════════════════════════
// FUNCIONES API WHATSAPP
// ═══════════════════════════════════════════════════════════════

async function enviarMenuPrincipal(to) {
    await hacerPeticionWA({
        messaging_product: "whatsapp",
        ...destinatario(to),
        type: "interactive",
        interactive: {
            type: "button",
            body: {
                text:
                    "¿Qué tal? Soy el asistente de *Plug&Go* ⚡\n\n" +
                    "Cuéntame, ¿en qué proyecto estás pensando?"
            },
            footer: { text: "Escribe 'reiniciar' en cualquier momento para volver aquí." },
            action: {
                buttons: [
                    { type: "reply", reply: { id: "btn_paneles",  title: "☀️ Paneles Solares"  } },
                    { type: "reply", reply: { id: "btn_cargador", title: "⚡ Cargador para EV" } }
                ]
            }
        }
    });
}

async function enviarBotonesVoltaje(to) {
    await hacerPeticionWA({
        messaging_product: "whatsapp",
        ...destinatario(to),
        type: "interactive",
        interactive: {
            type: "button",
            body: {
                text:
                    "2️⃣ de 4 — *¿Qué tipo de instalación eléctrica tienes disponible?*\n\n" +
                    "Si no estás seguro/a, también puedes mandarnos una *foto de tu medidor o recibo de luz* y lo checamos nosotros 📸"
            },
            footer: { text: "Escribe 'reiniciar' para empezar de nuevo." },
            action: {
                buttons: [
                    { type: "reply", reply: { id: "btn_220v",           title: "✅ Tengo 220V"        } },
                    { type: "reply", reply: { id: "btn_127v",           title: "🔌 Solo 127V"         } },
                    { type: "reply", reply: { id: "btn_nosabe_voltaje", title: "❓ No estoy seguro/a" } }
                ]
            }
        }
    });
}

const TEXTO_PEDIR_CODIGO =
    "🎟️ ¡Qué bien! Escribe tu *código de referido*.\n\n" +
    "_(Te lo dio la agencia o la persona que te recomendó. Si no lo tienes a la mano, escribe *no tengo*.)_";

async function enviarPreguntaReferido(to) {
    await hacerPeticionWA({
        messaging_product: "whatsapp",
        ...destinatario(to),
        type: "interactive",
        interactive: {
            type: "button",
            body: { text: "Antes de empezar: *¿vienes de una agencia o te recomendó alguien?* 🤝" },
            action: {
                buttons: [
                    { type: "reply", reply: { id: "btn_ref_si",    title: "✅ Sí"        } },
                    { type: "reply", reply: { id: "btn_ref_no",    title: "❌ No"        } },
                    { type: "reply", reply: { id: "btn_reiniciar", title: "🔄 Reiniciar" } }
                ]
            }
        }
    });
}

// Pregunta del cuestionario con botón 🔄 Reiniciar (el cliente puede seguir escribiendo su respuesta)
async function enviarPregunta(to, texto) {
    if (texto.length > 1024) return enviarTexto(to, texto); // límite del cuerpo de mensajes interactivos
    await hacerPeticionWA({
        messaging_product: "whatsapp",
        ...destinatario(to),
        type: "interactive",
        interactive: {
            type: "button",
            body: { text: texto },
            action: {
                buttons: [ { type: "reply", reply: { id: "btn_reiniciar", title: "🔄 Reiniciar" } } ]
            }
        }
    });
}

async function enviarTexto(to, texto) {
    await hacerPeticionWA({
        messaging_product: "whatsapp",
        ...destinatario(to),
        type: "text",
        text: { body: texto }
    });
}

// Ahora SÍ lanza el error (con el código de Meta en e.code) para que
// quien llama sepa que el mensaje no salió.
async function hacerPeticionWA(data) {
    try {
        await axios({
            method: 'POST',
            url: `https://graph.facebook.com/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`,
            headers: {
                'Authorization': `Bearer ${WHATSAPP_TOKEN}`,
                'Content-Type': 'application/json'
            },
            data
        });
    } catch (error) {
        const metaErr = error.response?.data?.error;
        console.error("Error API WhatsApp:", metaErr ?? error.message);
        const err = new Error(metaErr?.message ?? error.message);
        err.code = metaErr?.code;
        throw err;
    }
}

module.exports = app;
