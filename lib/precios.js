// ═══════════════════════════════════════════════════════════════
// LISTA DE PRECIOS PARA EL COTIZADOR (MXN, SIN IVA)
// ⚠️ VALORES DE EJEMPLO — actualízalos con la cotización de tu proveedor
//    y tu margen antes de activar COTIZADOR_PDF.
// ═══════════════════════════════════════════════════════════════
module.exports = {
    empresa: {
        nombre:    'Plug&Go',
        ubicacion: 'Chihuahua, México',
        telefono:  '639 188 6788',
        email:     'fernando_pinon22@outlook.com'
    },

    colorMarca: '#15A34A',     // verde Plug&Go (título, total y acentos)
    vigenciaDias: 15,
    iva: 0.16,

    panel: {
        descripcion: 'Panel solar monocristalino',
        precio: 2100                             // por pieza
    },

    // Inversor por tamaño (kW) → descripción y precio
    inversores: {
        1.5: { descripcion: 'Inversor de interconexión 1.5 kW', precio: 7500 },
        2:   { descripcion: 'Inversor de interconexión 2 kW',   precio: 8200 },
        3:   { descripcion: 'Inversor de interconexión 3 kW',   precio: 9200 },
        3.6: { descripcion: 'Inversor de interconexión 3.6 kW', precio: 9800 },
        4:   { descripcion: 'Inversor de interconexión 4 kW',   precio: 10200 },
        5:   { descripcion: 'Inversor de interconexión 5 kW',   precio: 10900 },
        6:   { descripcion: 'Inversor de interconexión 6 kW',   precio: 11900 },
        8:   { descripcion: 'Inversor de interconexión 8 kW',   precio: 16500 },
        10:  { descripcion: 'Inversor de interconexión 10 kW',  precio: 19500 }
    },

    estructuraPorPanel: 950,                     // aluminio, techo plano
    materialBase: 3200,                          // protecciones DC/AC, gabinete, tierra
    materialPorPanel: 350,                       // cable FV, conectores MC4, tubería
    manoObraPorPanel: 900,
    manoObraMinima: 4500,
    tramiteCFE: 3500,                            // contrato de interconexión y medidor bidireccional

    // ── Instalación de cargador para EV (precios reales) ──
    ev: {
        cuotaFija: 4000,                         // incluye material, mano de obra y los metros incluidos
        metrosIncluidos: 3,                      // metros de instalación que cubre la cuota fija
        precioMetroExtra: 400,                   // por cada metro adicional
        iva: 0,                                  // sin IVA; si piden factura se cotiza aparte con el 16%
        garantiaMeses: 6,
        metrosMaxAutomatico: 30                  // más de esto → la cotiza un asesor a mano
    }
};
