// ═══════════════════════════════════════════════════════════════
// PRE-DIMENSIONAMIENTO FOTOVOLTAICO (interconectado a CFE)
// Basado en NOM-001-SEDE-2012 Art. 690 / 310 / 240 / 250.
// ⚠️ Es una estimación automática para cotizar: valida siempre con
//    las fichas técnicas reales del panel e inversor que vayas a usar.
// ═══════════════════════════════════════════════════════════════

// ── Paneles: CAMBIA estos valores por los de la ficha técnica de tu proveedor ──
const PANELES = {
    600: { voc: 41.9, isc: 18.30, vmp: 34.9, imp: 17.20, betaVoc: -0.0025, betaVmp: -0.0030, fusibleMax: 35 },
    650: { voc: 45.1, isc: 18.40, vmp: 37.8, imp: 17.20, betaVoc: -0.0025, betaVmp: -0.0030, fusibleMax: 35 },
    700: { voc: 48.5, isc: 18.45, vmp: 40.7, imp: 17.20, betaVoc: -0.0025, betaVmp: -0.0030, fusibleMax: 35 }
};

// ── Sitio (Delicias / Centro-Sur de Chihuahua) ──
const SITIO = {
    hsp: 6.0,             // horas solares pico promedio anual
    pr: 0.80,             // performance ratio (temperatura, cableado, inversor, suciedad)
    coberturaMin: 0.95,   // mínimo % del consumo base a cubrir
    metodo: 'top',        // 'top' = promedio de los bimestres más altos · 'anual' = promedio real
    topBimestres: 3,
    tMin: -10,            // °C, mínima histórica de diseño (Voc en frío)
    tCeldaMax: 70,        // °C, celda en verano (Vmp en caliente)
    tAmbDC: 50,           // °C, ambiente del conductor DC en azotea
    tAmbAC: 35,           // °C, ambiente del conductor AC
    distDC: 15,           // m, arreglo → inversor (un sentido)
    distAC: 15,           // m, inversor → tablero / medidor
    caidaMaxDC: 0.02,
    caidaMaxAC: 0.02
};

// ── Inversor string genérico (ajusta al modelo que manejes) ──
const INVERSOR = {
    vdcMax: 550,          // V, tensión DC máxima de entrada
    vMpptMin: 90,         // V, mínimo del rango MPPT
    vAC: 220,             // V, salida (2F-3H o 1F 220 V)
    ratioMax: 1.25,       // relación DC/AC máxima aceptada
    tamanos: [1.5, 2, 3, 3.6, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50] // kW
};

// ── Tablas NOM-001-SEDE-2012 (cobre) ──
const CALIBRES = ['14', '12', '10', '8', '6', '4', '3', '2', '1', '1/0', '2/0'];
const AMP_90 = { '14': 25, '12': 30, '10': 40, '8': 55, '6': 75, '4': 95, '3': 115, '2': 130, '1': 145, '1/0': 170, '2/0': 195 }; // 310-15(b)(16)
const AMP_75 = { '14': 20, '12': 25, '10': 35, '8': 50, '6': 65, '4': 85, '3': 100, '2': 115, '1': 130, '1/0': 150, '2/0': 175 };
const R_OHM_KM = { '14': 10.3, '12': 6.50, '10': 4.07, '8': 2.55, '6': 1.61, '4': 1.01, '3': 0.802, '2': 0.636, '1': 0.505, '1/0': 0.399, '2/0': 0.317 }; // cobre trenzado, 75 °C
const MM2 = { '14': 2.08, '12': 3.31, '10': 5.26, '8': 8.37, '6': 13.3, '4': 21.2, '3': 26.7, '2': 33.6, '1': 42.4, '1/0': 53.5, '2/0': 67.4 };
const LIMITE_OCPD_PEQ = { '14': 15, '12': 20, '10': 30 };  // 240-4(d)

const BREAKERS   = [15, 20, 25, 30, 40, 50, 60, 70, 80, 100, 125, 150, 175, 200];
const FUSIBLES   = [10, 12, 15, 20, 25, 30, 32, 35, 40];
const SECC_DC    = [16, 25, 32, 40, 63, 80, 100, 125];
const TIERRA_122 = [[15, '14'], [20, '12'], [60, '10'], [100, '8'], [200, '6'], [300, '4'], [400, '3']]; // 250-122

// Factor de corrección por temperatura ambiente, 310-15(b)(2)(a)
function fTemp(tAmb, aislamiento) {
    const t90 = [[30, 1.0], [35, 0.96], [40, 0.91], [45, 0.87], [50, 0.82], [55, 0.76], [60, 0.71], [70, 0.58]];
    const t75 = [[30, 1.0], [35, 0.94], [40, 0.88], [45, 0.82], [50, 0.75], [55, 0.67], [60, 0.58], [70, 0.33]];
    const tabla = aislamiento === 90 ? t90 : t75;
    return (tabla.find(([t]) => tAmb <= t) ?? tabla[tabla.length - 1])[1];
}

const sigEstandar = (lista, valor) => lista.find(v => v >= valor) ?? null;
const r1 = x => Math.round(x * 10) / 10;
const r2 = x => Math.round(x * 100) / 100;

// ═══════════════════════════════════════════════════════════════
// CONSUMO
// historial: [{ inicio:'YYYY-MM-DD', fin:'YYYY-MM-DD', kwh }]
// ═══════════════════════════════════════════════════════════════
function analizarConsumo(historial) {
    const dias = p => {
        const d = (new Date(p.fin) - new Date(p.inicio)) / 86400000;
        return Number.isFinite(d) && d > 0 && d < 120 ? d : 61; // bimestral por defecto
    };

    // Quitar duplicados (por fecha fin) y ordenar del más reciente al más viejo
    const unicos = [...new Map(
        historial.filter(p => Number.isFinite(+p.kwh) && +p.kwh >= 0).map(p => [p.fin, { ...p, kwh: +p.kwh }])
    ).values()].sort((a, b) => new Date(b.fin) - new Date(a.fin));

    let totalKwh = 0, totalDias = 0;
    const usados = [];
    for (const p of unicos) {
        if (totalDias >= 360) break;
        totalKwh  += p.kwh;
        totalDias += dias(p);
        usados.push(p);
    }
    if (totalDias === 0) return null;

    const anualReal = totalKwh * 365 / totalDias;

    // Base de diseño: promedio de los N bimestres más altos de los últimos 12 meses
    const top = [...usados].sort((a, b) => b.kwh - a.kwh).slice(0, SITIO.topBimestres);
    const topKwh  = top.reduce((s, p) => s + p.kwh, 0);
    const topDias = top.reduce((s, p) => s + dias(p), 0);
    const anualTop = topKwh * 365 / topDias;

    const anual = SITIO.metodo === 'top' ? anualTop : anualReal;
    return {
        metodo: SITIO.metodo,
        anualRealKwh: Math.round(anualReal),
        mensualRealKwh: Math.round(anualReal / 12),
        top: top.map(p => p.kwh),
        promedioTopBim: Math.round(topKwh / top.length),
        anualKwh:   Math.round(anual),
        mensualKwh: Math.round(anual / 12),
        diarioKwh:  r1(anual / 365),
        diasCubiertos: Math.round(totalDias),
        periodosUsados: usados.length,
        maxPeriodo: usados.reduce((m, p) => (p.kwh > m.kwh ? p : m), usados[0]),
        anualizado: totalDias < 330 // menos de ~11 meses de datos → estimación
    };
}

// ═══════════════════════════════════════════════════════════════
// DIMENSIONAMIENTO POR TIPO DE PANEL
// ═══════════════════════════════════════════════════════════════
function dimensionar(anualKwh, wp, opciones = {}) {
    const p  = PANELES[wp];
    const vAC = opciones.vAC ?? INVERSOR.vAC;
    const prodPorKwp = SITIO.hsp * 365 * SITIO.pr;          // kWh/kWp/año

    // ── A) Número de paneles ──
    const kwpReq = anualKwh / prodPorKwp;
    const n      = Math.max(1, Math.ceil(kwpReq * SITIO.coberturaMin * 1000 / wp));
    const kwp    = n * wp / 1000;
    const prodAnual = Math.round(kwp * prodPorKwp);

    // ── Strings (Voc en frío / Vmp en caliente) ──
    const vocFrio   = p.voc * (1 + p.betaVoc * (SITIO.tMin - 25));
    const vmpCalor  = p.vmp * (1 + p.betaVmp * (SITIO.tCeldaMax - 25));
    const maxSerie  = Math.floor(INVERSOR.vdcMax / vocFrio);
    const minSerie  = Math.ceil(INVERSOR.vMpptMin / vmpCalor);

    let strings = null, porString = null;
    for (let s = Math.ceil(n / maxSerie); s <= n; s++) {
        if (n % s === 0 && n / s >= minSerie && n / s <= maxSerie) { strings = s; porString = n / s; break; }
    }
    const usarMicro = strings === null; // muy pocos paneles para un string → microinversores

    const vocString = porString ? vocFrio * porString : vocFrio;
    const vmpString = porString ? p.vmp * porString : p.vmp;

    // ── B) Inversor ──
    const invKw = sigEstandar(INVERSOR.tamanos, kwp / INVERSOR.ratioMax) ?? INVERSOR.tamanos.at(-1);
    const ratio = kwp / invKw;
    const iAC   = invKw * 1000 / vAC;

    // ── C) Regulador (solo sistemas aislados con baterías) ──
    const vBat = 48;
    const reguladorAisladoA = Math.ceil((kwp * 1000 / vBat) * 1.25);

    // ── D) Protecciones ──
    const iMaxString   = 1.25 * p.isc;                  // 690-8(a)(1)
    const iDisenoDC    = 1.56 * p.isc;                  // 690-8(b)
    const requiereFus  = (strings ?? 0) >= 3;           // con 1-2 strings en paralelo no se requieren
    const fusible      = requiereFus ? sigEstandar(FUSIBLES, iDisenoDC) : null;
    const fusibleOk    = !fusible || fusible <= p.fusibleMax;
    const seccDcA      = sigEstandar(SECC_DC, iMaxString * (strings ?? 1));
    const vDcClase     = vocString <= 600 ? 600 : 1000;
    const breakerAC    = sigEstandar(BREAKERS, 1.25 * iAC);

    // ── E) Conductores ──
    // DC: cable fotovoltaico 90 °C, en azotea
    const fDC = fTemp(SITIO.tAmbDC, 90);
    const calibreDC = CALIBRES.find(c =>
        AMP_90[c] * fDC >= iDisenoDC &&
        AMP_75[c] >= iMaxString &&
        (2 * SITIO.distDC * p.imp * R_OHM_KM[c] / 1000) / vmpString <= SITIO.caidaMaxDC
    );
    const caidaDC = calibreDC ? 2 * SITIO.distDC * p.imp * R_OHM_KM[calibreDC] / 1000 / vmpString : null;

    // AC: THHW-LS, terminales a 75 °C; mínimo 12 AWG
    const fAC = fTemp(SITIO.tAmbAC, 75);
    const calibreAC = CALIBRES.slice(1).find(c =>
        AMP_75[c] * fAC >= 1.25 * iAC &&
        AMP_75[c] * fAC >= breakerAC * 0.8 &&
        (!LIMITE_OCPD_PEQ[c] || breakerAC <= LIMITE_OCPD_PEQ[c]) &&
        (2 * SITIO.distAC * iAC * R_OHM_KM[c] / 1000) / vAC <= SITIO.caidaMaxAC
    );
    const caidaAC = calibreAC ? 2 * SITIO.distAC * iAC * R_OHM_KM[calibreAC] / 1000 / vAC : null;

    const tierra = ocpd => (TIERRA_122.find(([a]) => ocpd <= a) ?? TIERRA_122.at(-1))[1];
    const tierraDC = tierra(fusible ?? Math.ceil(iDisenoDC));
    const tierraAC = tierra(breakerAC);

    return {
        wp, n, kwp: r2(kwp), kwpReq: r2(kwpReq), prodAnual,
        cobertura: Math.round(prodAnual / anualKwh * 100),
        strings, porString, usarMicro, maxSerie, minSerie,
        vocString: r1(vocString), vmpString: r1(vmpString), vmpCalorString: r1(vmpCalor * (porString ?? 1)),
        isc: p.isc,
        inversor: { kw: invKw, ratio: r2(ratio), iAC: r1(iAC), vAC },
        reguladorAisladoA, vBat,
        dc: {
            iMaxString: r1(iMaxString), iDiseno: r1(iDisenoDC),
            fusible, fusibleOk, fusibleMaxPanel: p.fusibleMax,
            seccionadorA: seccDcA, seccionadorV: vDcClase, dpsV: vDcClase
        },
        ac: { breaker: breakerAC, polos: vAC >= 200 ? 2 : 1 },
        cables: {
            dc: calibreDC, dcMm2: calibreDC ? MM2[calibreDC] : null, caidaDC: caidaDC && r2(caidaDC * 100),
            ac: calibreAC, caidaAC: caidaAC && r2(caidaAC * 100),
            tierraDC, tierraAC
        }
    };
}

// ═══════════════════════════════════════════════════════════════
// LÍMITES DAC (kWh/mes promedio, 12 meses)
// ═══════════════════════════════════════════════════════════════
const LIMITE_DAC = { '1': 250, '1A': 300, '1B': 400, '1C': 850, '1D': 1000, '1E': 2000, '1F': 2500 };

// ═══════════════════════════════════════════════════════════════
// REPORTE PARA WHATSAPP
// ═══════════════════════════════════════════════════════════════
function generarReporte(recibo, consumo) {
    const hilos = recibo.no_hilos ?? null;
    const tarifa = (recibo.tarifa ?? '').toUpperCase().replace(/\s/g, '');
    const limite = LIMITE_DAC[tarifa];

    let txt = `☀️ *PRE-DIMENSIONAMIENTO AUTOMÁTICO*\n`;
    txt += `👤 ${recibo.titular ?? '—'} | Servicio ${recibo.no_servicio ?? '—'}\n`;
    txt += `📍 ${recibo.ciudad ?? '—'} | Tarifa ${tarifa || '—'} | ${hilos ?? '?'} hilos\n\n`;

    txt += `📊 *Consumo (últimos ${consumo.periodosUsados} bimestres, ${consumo.diasCubiertos} días)*\n`;
    txt += `• Real: ${consumo.anualRealKwh.toLocaleString('es-MX')} kWh/año · ${consumo.mensualRealKwh} kWh/mes\n`;
    txt += `• Top ${consumo.top.length} bimestres: ${consumo.top.join(', ')} kWh → promedio ${consumo.promedioTopBim} kWh/bim\n`;
    txt += `• *Base de diseño (${consumo.metodo === 'top' ? `top ${consumo.top.length}` : 'promedio anual'}): ${consumo.anualKwh.toLocaleString('es-MX')} kWh/año* · ${consumo.mensualKwh} kWh/mes\n`;
    txt += `• Periodo más alto: ${consumo.maxPeriodo.kwh} kWh (${consumo.maxPeriodo.inicio} a ${consumo.maxPeriodo.fin})\n`;
    if (limite) {
        const pct = Math.round(consumo.mensualRealKwh / limite * 100);
        txt += `• Límite DAC ${tarifa}: ${limite} kWh/mes → está al *${pct}%*${pct >= 100 ? ' ⚠️ YA EN DAC o en riesgo' : ''}\n`;
    }
    if (consumo.anualizado) txt += `⚠️ Menos de 11 meses de historial: consumo anualizado, confirmar con el cliente.\n`;
    if (hilos === 2) {
        txt += `⚠️ Servicio 1F-2H (127 V): un inversor string de 220 V requiere cambio a 2F-3H con CFE, o usar microinversores de 127 V.\n`;
    }
    txt += `\n_Supuestos: HSP ${SITIO.hsp}, PR ${SITIO.pr}, Tmin ${SITIO.tMin} °C, ${SITIO.distDC} m DC / ${SITIO.distAC} m AC._\n`;

    for (const wp of [600, 650, 700]) {
        const d = dimensionar(consumo.anualKwh, wp, { vAC: INVERSOR.vAC });
        txt += `\n━━━━━━━━━━━━━━━\n`;
        txt += `🔷 *PANEL ${wp} W*\n`;
        const cobReal = Math.round(d.prodAnual / consumo.anualRealKwh * 100);
        txt += `*A) Paneles:* ${d.n} → ${d.kwp} kWp · ${d.prodAnual.toLocaleString('es-MX')} kWh/año (${d.cobertura}% de la base, ${cobReal}% del consumo real)\n`;
        if (d.usarMicro) {
            txt += `   Muy pocos paneles para un string (mín. ${d.minSerie} en serie) → *microinversores*\n`;
        } else {
            txt += `   Arreglo: ${d.strings} string(s) de ${d.porString} → Voc frío ${d.vocString} V · Vmp ${d.vmpString} V (caliente ${d.vmpCalorString} V)\n`;
        }
        txt += `*B) Inversor:* ${d.inversor.kw} kW (DC/AC ${d.inversor.ratio}) · ${d.inversor.iAC} A a ${d.inversor.vAC} V\n`;
        txt += `   Entrada requerida: ≥ ${d.vocString} V DC, Isc ≥ ${d.isc} A por MPPT\n`;
        txt += `*C) Regulador:* No requiere (interconectado, el inversor tiene MPPT). Si fuera aislado a ${d.vBat} V: controlador MPPT ≥ ${d.reguladorAisladoA} A\n`;
        txt += `*D) Protecciones DC:* `;
        txt += d.dc.fusible
            ? `fusible gPV ${d.dc.fusible} A por string${d.dc.fusibleOk ? '' : ` ⚠️ excede máx. del panel (${d.dc.fusibleMaxPanel} A)`}; `
            : `sin fusibles de string (≤2 en paralelo); `;
        txt += `seccionador DC ${d.dc.seccionadorV} V / ${d.dc.seccionadorA} A; DPS DC tipo 2 ${d.dc.dpsV} V\n`;
        txt += `   *Protecciones AC:* termomagnético ${d.ac.polos}P ${d.ac.breaker} A; DPS AC tipo 2; desconectador AC visible para CFE\n`;
        txt += `*E) Cable FV:* ${d.cables.dc ? `${d.cables.dc} AWG (${d.cables.dcMm2} mm²), caída ${d.cables.caidaDC}%` : '⚠️ revisar manualmente'}\n`;
        txt += `   Cable AC: ${d.cables.ac ? `${d.cables.ac} AWG THHW-LS, caída ${d.cables.caidaAC}%` : '⚠️ revisar manualmente'}\n`;
        txt += `   Tierra: DC ${d.cables.tierraDC} AWG · AC ${d.cables.tierraAC} AWG\n`;
    }

    txt += `\n_Estimación automática. Validar con fichas técnicas del panel/inversor y visita técnica._`;
    return txt;
}

// ═══════════════════════════════════════════════════════════════
// RESUMEN PARA EL CLIENTE (plan al instante, sin precio todavía)
// ═══════════════════════════════════════════════════════════════
const PANEL_CLIENTE = 600; // potencia que se le propone al cliente

function resumenCliente(consumo, wp = PANEL_CLIENTE) {
    const d = dimensionar(consumo.anualKwh, wp);
    const genMes = Math.round(d.prodAnual / 12);
    const cubre  = Math.round(d.prodAnual / consumo.anualRealKwh * 100);
    return (
        "☀️ *¡Listo! Ya leí tu recibo.*\n\n" +
        `📊 Consumes en promedio *${consumo.mensualRealKwh} kWh al mes*.\n\n` +
        "🔆 *Tu plan solar recomendado:*\n" +
        `• ${d.n} paneles de ${wp} W (${d.kwp} kWp)\n` +
        `• Inversor de ${d.inversor.kw} kW\n` +
        `• Generaría ~${genMes} kWh al mes ` +
        (cubre >= 100 ? '→ *cubre el 100% de tu consumo* ✅\n\n' : `→ cubre ~${cubre}% de tu consumo\n\n`) +
        "Un asesor te manda el *precio* en breve por este chat 💬\n\n" +
        "_Plan estimado con tu historial de consumo; se confirma en la visita técnica._"
    );
}

module.exports = { analizarConsumo, dimensionar, generarReporte, resumenCliente, PANELES, SITIO, INVERSOR };
