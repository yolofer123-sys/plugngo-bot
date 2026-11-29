// ═══════════════════════════════════════════════════════════════
// LECTURA DE RECIBO CFE EN PDF — solo reglas, sin IA
// 1. Descarga el PDF de WhatsApp
// 2. Saca la capa de texto con pdf-parse
// 3. Extrae los campos con expresiones regulares y los valida
// Si el PDF no tiene texto (escaneo sin OCR) o algo no cuadra,
// regresa ok:false y el lead se marca para revisión manual.
// ═══════════════════════════════════════════════════════════════
const axios    = require('axios');
const pdfParse = require('pdf-parse/lib/pdf-parse.js'); // ruta directa: evita el modo debug del index

const { WHATSAPP_TOKEN, GRAPH_API_VERSION = 'v25.0' } = process.env;

const MESES = { ENE: 1, FEB: 2, MAR: 3, ABR: 4, MAY: 5, JUN: 6, JUL: 7, AGO: 8, SEP: 9, OCT: 10, NOV: 11, DIC: 12 };

function fechaISO(dia, mes, anio2) {
    const m = MESES[mes.toUpperCase()];
    if (!m) return null;
    return `20${anio2}-${String(m).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}
const num = s => Number(String(s).replace(/,/g, ''));
const diasEntre = (a, b) => (new Date(b) - new Date(a)) / 86400000;

// ── 1. Descargar media de WhatsApp ──
async function descargarMedia(mediaId) {
    const auth = { Authorization: `Bearer ${WHATSAPP_TOKEN}` };
    const { data: meta } = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/${mediaId}`, { headers: auth });
    const { data } = await axios.get(meta.url, { headers: auth, responseType: 'arraybuffer' });
    return Buffer.from(data);
}

// ── 2-3. Parsear el texto del recibo ──
function parsearTextoRecibo(texto) {
    const t = texto.replace(/\r/g, '');
    const r = { historial: [], errores: [] };

    r.no_servicio = t.match(/NO\.?\s*DE\s*SERVICIO:\s*(\d{12})/i)?.[1] ?? null;
    r.tarifa      = t.match(/TARIFA:\s*(DAC|PDBT|GDBT|GDMTO|GDMTH|RABT|APBT|1[A-F]?)/i)?.[1]?.toUpperCase() ?? null;
    r.no_hilos    = Number(t.match(/NO\.?\s*HILOS:\s*(\d)/i)?.[1]) || null;

    // Titular = primera línea con texto; ciudad = línea anterior a "NO. DE SERVICIO"
    const lineas = t.split('\n').map(l => l.trim().split(/\s{3,}/)[0]).filter(Boolean);
    r.titular = lineas[0] ?? null;
    const iServ = lineas.findIndex(l => /NO\.?\s*DE\s*SERVICIO/i.test(l));
    r.ciudad = iServ > 0 ? lineas[iServ - 1] : null;

    // Periodo facturado actual: "PERIODO FACTURADO:15 SEP 26-13 NOV 26"
    const pf = t.match(/PERIODO\s*FACTURADO:\s*(\d{1,2})\s*([A-Z]{3})\s*(\d{2})\s*-\s*(\d{1,2})\s*([A-Z]{3})\s*(\d{2})/i);
    let periodoActual = null;
    if (pf) {
        periodoActual = { inicio: fechaISO(pf[1], pf[2], pf[3]), fin: fechaISO(pf[4], pf[5], pf[6]), kwh: null };
    }

    // kWh del periodo actual = suma de escalones (Básico/Intermedio/Excedente).
    // El texto viene pegado: "Básico2501.019254.75" → 250 kWh a $1.019.
    // El precio siempre es X.XXX, así que los kWh son los dígitos anteriores.
    let kwhActual = 0, hayEscalones = false;
    for (const m of t.matchAll(/(B[aá]sico|Intermedio(?:\s*(?:alto|bajo))?|Excedente)\s*([\d,]+?)\s*(\d\.\d{3})/gi)) {
        kwhActual += num(m[2]);
        hayEscalones = true;
    }
    if (periodoActual && hayEscalones) periodoActual.kwh = kwhActual;

    // Tabla CONSUMO HISTÓRICO: "del 17 JUL 26 al 15 SEP 26466$771.00$771.00"
    // El año siempre trae 2 dígitos, por eso los kWh pegados se separan bien.
    const reFila = /del\s*(\d{1,2})\s*([A-Z]{3})\s*(\d{2})\s*al\s*(\d{1,2})\s*([A-Z]{3})\s*(\d{2})\s*([\d,]+)\s*\$\s*([\d,]+\.\d{2})/gi;
    for (const m of t.matchAll(reFila)) {
        r.historial.push({
            inicio:  fechaISO(m[1], m[2], m[3]),
            fin:     fechaISO(m[4], m[5], m[6]),
            kwh:     num(m[7]),
            importe: num(m[8])
        });
    }
    if (periodoActual?.kwh != null && !r.historial.some(p => p.fin === periodoActual.fin)) {
        r.historial.unshift(periodoActual);
    }
    r.periodo_actual = periodoActual;

    // ── Validaciones ──
    if (!r.no_servicio) r.errores.push('no se encontró número de servicio');
    if (r.historial.length === 0) r.errores.push('no se encontró consumo');
    for (const p of r.historial) {
        const d = diasEntre(p.inicio, p.fin);
        if (!p.inicio || !p.fin || !(d >= 20 && d <= 75)) r.errores.push(`periodo raro: ${p.inicio} a ${p.fin}`);
        if (!Number.isFinite(p.kwh) || p.kwh < 0 || p.kwh > 100000) r.errores.push(`kWh raro: ${p.kwh}`);
    }
    if (r.historial.length < 6) r.errores.push(`solo ${r.historial.length} periodo(s) de historial`);

    r.ok = r.historial.length > 0 && !r.errores.some(e => !e.startsWith('solo '));
    return r;
}

async function leerReciboPDF(mediaId) {
    const buffer = await descargarMedia(mediaId);
    let texto = '';
    try {
        texto = (await pdfParse(buffer)).text ?? '';
    } catch (e) {
        return { ok: false, errores: [`PDF ilegible: ${e.message}`], historial: [] };
    }
    if (texto.replace(/\s/g, '').length < 100) {
        return { ok: false, errores: ['PDF sin texto (escaneo sin OCR)'], historial: [] };
    }
    if (!/CFE|Comisi[oó]n Federal de Electricidad|NO\.?\s*DE\s*SERVICIO/i.test(texto)) {
        return { ok: false, errores: ['no parece un recibo de CFE'], historial: [] };
    }
    return parsearTextoRecibo(texto);
}

module.exports = { leerReciboPDF, parsearTextoRecibo };
