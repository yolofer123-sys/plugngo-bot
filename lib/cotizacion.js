// ═══════════════════════════════════════════════════════════════
// COTIZADOR PDF — genera una cotización con diseño limpio usando pdfmake
// (JavaScript puro, sin navegador: funciona en Vercel serverless).
// ═══════════════════════════════════════════════════════════════
const path = require('path');
const PdfPrinter = require('pdfmake');
const { dimensionar } = require('./solar');
const P = require('./precios');

// Fuente Poppins (archivos en /assets/fonts, licencia SIL OFL)
const fuente = archivo => path.join(__dirname, '..', 'assets', 'fonts', archivo);
const printer = new PdfPrinter({
    Poppins: {
        normal:      fuente('Poppins-Regular.ttf'),
        bold:        fuente('Poppins-SemiBold.ttf'),
        italics:     fuente('Poppins-Regular.ttf'),
        bolditalics: fuente('Poppins-SemiBold.ttf')
    },
    PoppinsMedium: {
        normal:      fuente('Poppins-Medium.ttf'),
        bold:        fuente('Poppins-SemiBold.ttf'),
        italics:     fuente('Poppins-Medium.ttf'),
        bolditalics: fuente('Poppins-SemiBold.ttf')
    }
});

const LOGO = path.join(__dirname, '..', 'assets', 'logo.png');

// Paleta Plug&Go: verde, negro y blanco
const VERDE       = P.colorMarca;   // definido en precios.js
const VERDE_CLARO = '#EAF7EF';
const GRIS_TEXTO  = '#3F3F46';
const GRIS_SUAVE  = '#71717A';
const GRIS_FONDO  = '#F4F4F5';
const NEGRO       = '#0A0A0A';
const BLANCO      = '#FFFFFF';

const pesos = n => '$' + Number(n).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fechaLarga = d => d.toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' }).replace('.', '');

// ── Arma los conceptos y totales a partir del dimensionamiento ──
function calcularCotizacion(consumo, wp) {
    const d = dimensionar(consumo.anualKwh, wp);
    const inv = P.inversores[d.inversor.kw] ?? { descripcion: `Inversor de interconexión ${d.inversor.kw} kW`, precio: 0 };

    const conceptos = [
        { concepto: `${P.panel.descripcion} ${wp} W`, cant: d.n, unidad: 'Piezas', precio: P.panel.precio },
        { concepto: inv.descripcion, cant: 1, unidad: 'Pieza', precio: inv.precio },
        { concepto: 'Estructura de aluminio', cant: d.n, unidad: 'Paneles', precio: P.estructuraPorPanel },
        { concepto: 'Material eléctrico y protecciones', cant: 1, unidad: 'Lote', precio: P.materialBase + P.materialPorPanel * d.n },
        { concepto: 'Instalación y puesta en marcha', cant: 1, unidad: 'Servicio', precio: Math.max(P.manoObraMinima, P.manoObraPorPanel * d.n) },
        { concepto: 'Trámite de interconexión CFE', cant: 1, unidad: 'Servicio', precio: P.tramiteCFE }
    ].map(c => ({ ...c, importe: c.cant * c.precio }));

    const subtotal = conceptos.reduce((s, c) => s + c.importe, 0);
    const iva      = subtotal * P.iva;
    const total    = subtotal + iva;
    return { d, conceptos, subtotal, iva, total };
}

// Lo que el cliente pagó a CFE en los últimos ~12 meses (si el recibo trae importes)
function pagoAnualCFE(historial) {
    const conImporte = (historial ?? []).filter(p => Number.isFinite(p.importe));
    if (conImporte.length < 3) return null;
    const ord = [...conImporte].sort((a, b) => new Date(b.fin) - new Date(a.fin));
    let dias = 0, total = 0;
    for (const p of ord) {
        if (dias >= 360) break;
        const dd = (new Date(p.fin) - new Date(p.inicio)) / 86400000 || 61;
        dias += dd; total += p.importe;
    }
    return dias ? total * 365 / dias : null;
}

// ═══════════════════════════════════════════════════════════════
// DEFINICIÓN DEL DOCUMENTO
// ═══════════════════════════════════════════════════════════════
function definirDocumento({ folio, fecha, cliente, consumo, historial, wp }) {
    const c = calcularCotizacion(consumo, wp);
    const vence = new Date(fecha.getTime() + P.vigenciaDias * 86400000);
    const genMes = Math.round(c.d.prodAnual / 12);
    const cubre  = Math.min(100, Math.round(c.d.prodAnual / consumo.anualRealKwh * 100));
    const pagoAnual = pagoAnualCFE(historial);
    const ahorro = pagoAnual ? pagoAnual * Math.min(cubre, 95) / 100 : null;
    const retorno = ahorro ? c.total / ahorro : null;
    const E = P.empresa;

    const etiquetaValor = (etiqueta, valor) => [
        { text: etiqueta, bold: true, color: NEGRO, alignment: 'right' },
        { text: valor, alignment: 'right', color: GRIS_TEXTO }
    ];

    const tarjeta = (titulo, valor) => ({
        stack: [
            { text: valor, fontSize: 14, bold: true, color: VERDE },
            { text: titulo, fontSize: 8, color: GRIS_SUAVE, margin: [0, 2, 0, 0] }
        ],
        fillColor: VERDE_CLARO,
        margin: [10, 6, 10, 5]
    });

    const filaTotal = (etiqueta, valor, opts = {}) => {
        const fondo = opts.destacado ? VERDE : (opts.fondo ? GRIS_FONDO : null);
        const color = opts.destacado ? BLANCO : null;
        const m = opts.destacado ? 5 : 3;
        return [
            { text: '', border: [false, false, false, false] },
            { text: etiqueta, alignment: 'right', bold: !!opts.destacado, color: color ?? GRIS_TEXTO, fillColor: fondo, margin: [0, m, 0, m] },
            { text: valor, alignment: 'right', bold: true, fontSize: opts.destacado ? 11 : 9, color: color ?? NEGRO, fillColor: fondo, margin: [0, m - 1, 6, m - 1] }
        ];
    };

    return {
        pageSize: 'LETTER',
        pageMargins: [40, 34, 40, 72],
        defaultStyle: { font: 'Poppins', fontSize: 9, color: GRIS_TEXTO, lineHeight: 1.0 },
        info: { title: `Cotización ${folio}`, author: E.nombre },

        footer: () => ({
            margin: [40, 0, 40, 0],
            stack: [
                { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 532, y2: 0, lineWidth: 0.8, lineColor: NEGRO }] },
                {
                    margin: [0, 8, 0, 0],
                    columns: [
                        { width: '*', fontSize: 8, stack: [
                            { text: E.nombre, bold: true, color: NEGRO },
                            E.ubicacion
                        ] },
                        { width: 'auto', alignment: 'right', fontSize: 8, stack: [
                            { text: [{ text: 'WhatsApp: ', bold: true, color: NEGRO }, E.telefono] },
                            { text: [{ text: 'Correo: ', bold: true, color: NEGRO }, E.email] }
                        ] }
                    ]
                }
            ]
        }),

        content: [
            // ── Encabezado ──
            {
                columns: [
                    { width: '*', stack: [{ image: LOGO, width: 120 }] },
                    { width: 'auto', table: { widths: ['auto', 'auto'], body: [
                        etiquetaValor('Fecha:', fechaLarga(fecha)),
                        etiquetaValor('Vigencia:', fechaLarga(vence)),
                        etiquetaValor('Total:', pesos(c.total))
                    ] }, layout: { defaultBorder: false, paddingLeft: () => 10, paddingTop: () => 0, paddingBottom: () => 0 } }
                ]
            },
            { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 532, y2: 0, lineWidth: 1.2, lineColor: NEGRO }], margin: [0, 10, 0, 14] },

            { text: `Cotización ${folio}`, fontSize: 19, bold: true, color: VERDE, margin: [0, 0, 0, 10] },

            // ── Cliente / Empresa ──
            {
                columns: [
                    { width: '*', stack: [
                        { text: cliente.nombre || 'Cliente', bold: true, color: NEGRO },
                        cliente.ciudad ?? '',
                        cliente.servicio ? `No. de servicio CFE: ${cliente.servicio}` : '',
                        { text: cliente.telefono ? `Teléfono: ${cliente.telefono}` : '', margin: [0, 8, 0, 0] }
                    ] },
                    { width: '*', alignment: 'right', stack: [
                        { text: E.nombre, bold: true, color: NEGRO },
                        E.ubicacion,
                        { text: `Teléfono: ${E.telefono}`, margin: [0, 8, 0, 0] }
                    ] }
                ],
                margin: [0, 0, 0, 14]
            },

            // ── Resumen del sistema ──
            { text: 'Tu sistema solar', bold: true, color: NEGRO, fontSize: 11, margin: [0, 0, 0, 6] },
            {
                table: { widths: ['*', '*', '*', '*'], body: [[
                    tarjeta('Potencia instalada', `${c.d.kwp} kWp`),
                    tarjeta('Paneles', `${c.d.n} × ${wp} W`),
                    tarjeta('Generación estimada', `${genMes} kWh/mes`),
                    tarjeta('Cubre de tu consumo', `${cubre}%`)
                ]] },
                layout: { hLineWidth: () => 0, vLineWidth: (i) => (i > 0 && i < 4 ? 6 : 0), vLineColor: () => '#FFFFFF', paddingLeft: () => 0, paddingRight: () => 0, paddingTop: () => 0, paddingBottom: () => 0 },
                margin: [0, 0, 0, 14]
            },

            // ── Conceptos ──
            {
                table: {
                    headerRows: 1,
                    widths: ['*', 60, 80, 80],
                    body: [
                        [
                            { text: 'Concepto', bold: true, color: BLANCO, fillColor: NEGRO, margin: [6, 6, 0, 6] },
                            { text: 'Cant.', bold: true, color: BLANCO, fillColor: NEGRO, alignment: 'right', margin: [0, 6, 0, 6] },
                            { text: 'Precio', bold: true, color: BLANCO, fillColor: NEGRO, alignment: 'right', margin: [0, 6, 0, 6] },
                            { text: 'Importe', bold: true, color: BLANCO, fillColor: NEGRO, alignment: 'right', margin: [0, 6, 6, 6] }
                        ],
                        ...c.conceptos.map(it => [
                            { text: it.concepto, font: 'PoppinsMedium', color: NEGRO, margin: [6, 5, 0, 4] },
                            { text: [{ text: String(it.cant), color: NEGRO }, { text: ` ${it.unidad.toLowerCase()}`, fontSize: 7.5, color: GRIS_SUAVE }], alignment: 'right', margin: [0, 5, 0, 4] },
                            { text: pesos(it.precio), alignment: 'right', margin: [0, 5, 0, 4] },
                            { text: pesos(it.importe), alignment: 'right', color: NEGRO, margin: [0, 5, 6, 4] }
                        ])
                    ]
                },
                layout: {
                    hLineWidth: () => 0,
                    vLineWidth: () => 0,
                    hLineColor: () => NEGRO,
                    fillColor: (i) => (i > 0 && i % 2 === 0 ? GRIS_FONDO : null)
                }
            },

            // ── Totales ──
            {
                table: {
                    widths: ['*', 110, 90],
                    body: [
                        filaTotal('Subtotal', pesos(c.subtotal), { fondo: true }),
                        filaTotal(`IVA ${Math.round(P.iva * 100)}%`, pesos(c.iva)),
                        filaTotal('Total', pesos(c.total), { destacado: true })
                    ]
                },
                layout: 'noBorders',
                margin: [0, 4, 0, 12]
            },

            // ── Ahorro estimado ──
            ...(ahorro ? [{
                table: { widths: ['*'], body: [[{
                    stack: [
                        { text: 'Tu ahorro estimado', bold: true, color: NEGRO, fontSize: 11, margin: [0, 0, 0, 4] },
                        { text: [
                            'Según tu historial pagas cerca de ', { text: pesos(pagoAnual), bold: true, color: NEGRO },
                            ' al año a CFE. Con este sistema podrías ahorrar hasta ', { text: pesos(ahorro), bold: true, color: VERDE },
                            ' al año, recuperando tu inversión en aproximadamente ', { text: `${retorno.toFixed(1)} años`, bold: true, color: NEGRO }, '.'
                        ] }
                    ],
                    margin: [12, 8, 12, 8],
                    fillColor: VERDE_CLARO
                }]], dontBreakRows: true },
                layout: 'noBorders',
                margin: [0, 0, 0, 12]
            }] : []),

            // ── Condiciones ──
            { unbreakable: true, stack: [
                { text: 'Condiciones', bold: true, color: NEGRO, margin: [0, 0, 0, 3] },
                {
                    ul: [
                        `Precios en pesos mexicanos, válidos por ${P.vigenciaDias} días o hasta agotar existencias.`,
                        'Cotización válida para el dimensionamiento de este trabajo. Es necesaria una visita técnica para confirmar que no se requieren trabajos adicionales, como impermeabilización, cambio de centro de carga o cambio de mufa.',
                        'Garantía de equipos según fabricante y garantía de instalación de 12 meses.'
                    ],
                    fontSize: 8,
                    color: GRIS_SUAVE
                }
            ] }
        ]
    };
}

// Devuelve el PDF como Buffer
function generarCotizacionPDF(opciones) {
    return new Promise((resolve, reject) => {
        try {
            const doc = printer.createPdfKitDocument(definirDocumento(opciones));
            const partes = [];
            doc.on('data', ch => partes.push(ch));
            doc.on('end', () => resolve(Buffer.concat(partes)));
            doc.on('error', reject);
            doc.end();
        } catch (e) { reject(e); }
    });
}

// Folio corto y legible: PNG-AAMMDD-últimos 4 del teléfono
const generarFolio = (telefono, fecha = new Date()) =>
    `PNG-${fecha.toISOString().slice(2, 10).replace(/-/g, '')}-${String(telefono).slice(-4)}`;

module.exports = { generarCotizacionPDF, calcularCotizacion, generarFolio };
