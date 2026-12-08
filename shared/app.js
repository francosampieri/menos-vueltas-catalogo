// ══ CONFIGURACIÓN ══
const WHATSAPP_NUM = '5492617716916'; // reemplazar con número real
const SHEETS_URL_PUBLICA = 'https://script.google.com/macros/s/AKfycbwdeAOUpuvDXhna8B4UCGnh3eyl2Uy_69qdjiCz4sthAVdsvkPwhpSlUcE5e-h8yZhDIg/exec';

// CANAL lo define cada página (B2C o B2B) con <script>window.CANAL='B2C'</script>
// ANTES de cargar este archivo. Fallback a B2C por seguridad si no se definió.
const CANAL = (typeof window !== 'undefined' && window.CANAL) ? window.CANAL : 'B2C';

// ══ ORDEN EDITORIAL DEL CATÁLOGO ══
// Esta capa sólo cambia la posición visual de grupos ya elegibles. La clave
// sigue el esquema canal → categoría → subcategoría → Id_Grupo[], para que
// cada canal conserve sus decisiones de exhibición de forma independiente.
const OrdenEditorialCatalogo = (() => {
  const configuracion = Object.freeze({
    B2C: Object.freeze({
      'Almacén': Object.freeze({
        'Conservas': Object.freeze(['298', '41', '42']),
        'Arroz y Puré de Papas': Object.freeze(['316', '65']),
        'Fideos': Object.freeze(['315', '314', '67', '66', '68']),
        'Especias': Object.freeze(['62', '43', '44', '45']),
        'Salsas y Aderezos': Object.freeze(['271', '98', '102', '101', '97', '100', '99'])
      }),
      'Desayuno y Mediatarde': Object.freeze({
        'Dulces y Endulzantes': Object.freeze(['317', '136', '290']),
        'Café': Object.freeze(['285', '286', '118', '119', '120']),
        'Cereales': Object.freeze(['122', '124', '123']),
        'Yerba Mate': Object.freeze(['173', '171'])
      }),
      'Snacks y Golosinas': Object.freeze({
        'Snacks Salados': Object.freeze(['252', '279', '253'])
      })
    }),
    B2B: Object.freeze({
      'Almacén': Object.freeze({
        'Conservas': Object.freeze(['41', '42']),
        'Especias': Object.freeze(['62', '43', '44', '45']),
        'Salsas y Aderezos': Object.freeze(['271', '98', '102', '101', '97', '100', '99'])
      }),
      'Desayuno y Mediatarde': Object.freeze({
        'Café': Object.freeze(['285', '286', '118', '119', '120']),
        'Cereales': Object.freeze(['122', '124', '123']),
        'Yerba Mate': Object.freeze(['173', '171'])
      }),
      'Snacks y Golosinas': Object.freeze({
        'Snacks Salados': Object.freeze(['252', '279', '253'])
      })
    })
  });

  function getPriorityIds(channel, category, subcategory, configuration = configuracion) {
    const priorities = configuration?.[channel]?.[category]?.[subcategory];
    return Array.isArray(priorities) ? priorities.map(String) : [];
  }

  function compareAlphabetically(groupA, groupB) {
    const byName = String(groupA.nombre || '').localeCompare(String(groupB.nombre || ''), 'es', { sensitivity: 'base' });
    if (byName !== 0) return byName;
    return String(groupA.marca || '').localeCompare(String(groupB.marca || ''), 'es', { sensitivity: 'base' });
  }

  function sortGroups({ channel, category, subcategory, groups, configuration = configuracion }) {
    const priorities = getPriorityIds(channel, category, subcategory, configuration);
    const positions = new Map();
    priorities.forEach(id => {
      if (!positions.has(id)) positions.set(id, positions.size);
    });

    return groups.slice().sort((groupA, groupB) => {
      const positionA = positions.get(String(groupA.id));
      const positionB = positions.get(String(groupB.id));
      const isPriorityA = positionA !== undefined;
      const isPriorityB = positionB !== undefined;
      if (isPriorityA || isPriorityB) {
        if (isPriorityA && isPriorityB) return positionA - positionB;
        return isPriorityA ? -1 : 1;
      }
      return compareAlphabetically(groupA, groupB);
    });
  }

  return Object.freeze({ getPriorityIds, sortGroups });
})();

// La disponibilidad pública es una decisión manual publicada con el catálogo.
// No se deriva de saldo ni de ningún otro dato interno.
const DisponibilidadPublica = (() => {
  const message = 'Producto sin stock.';
  const isUnavailable = producto => producto?.['Sin_Stock'] === true;
  const hasUnavailableItems = items => items.some(item => item.unavailable === true);
  return Object.freeze({ message, isUnavailable, hasUnavailableItems });
})();

function productoNoDisponible(producto) {
  return DisponibilidadPublica.isUnavailable(producto);
}

// ══ VISTAS EDITORIALES TEMPORALES B2C ══
// Cada evento declara de forma explícita los Id_Grupo que desea reunir. No
// toma categorías, tags ni la marca de Nuevo como sustituto de esa lista.
const VistaEventoB2C = (() => {
  function eligibleGroupIds(definition, availableIds) {
    if (!definition?.active || !Array.isArray(definition.groupIds)) return [];
    const seen = new Set();
    return definition.groupIds
      .map(String)
      .filter(id => !seen.has(id) && seen.add(id))
      .filter(id => availableIds?.has(id));
  }

  function canOpen(definition, ids) {
    return definition?.active === true && Array.isArray(ids) && ids.length > 0;
  }

  return Object.freeze({ eligibleGroupIds, canOpen });
})();

// ══ ESTADO GLOBAL ══
let grupos          = {};  // id_grupo → { nombre, marca, categoria, subcategoria }
let catalogo        = {};  // id_grupo → [productos]
let carrito         = [];  // items del carrito
let codigoPromocional = null; // { code, percent }, validado contra Sheets para B2C
let resumenCarritoAbierto = false;
const rotaciones    = {};  // id_grupo → { timer, indexActual }

// El carrito dura solo lo que la pestaña. Guardamos referencias, nunca datos
// comerciales, para reconstruirlo siempre contra el catálogo recién cargado.
const CARRITO_SESION_VERSION = 1;
const claveCarritoSesion = `mv_carrito_v${CARRITO_SESION_VERSION}_${CANAL.toLowerCase()}`;

function leerCarritoSesion() {
  try {
    const datos = JSON.parse(sessionStorage.getItem(claveCarritoSesion));
    if (!datos || datos.version !== CARRITO_SESION_VERSION || datos.channel !== CANAL || !Array.isArray(datos.items)) {
      if (datos) sessionStorage.removeItem(claveCarritoSesion);
      return null;
    }
    const items = datos.items
      .map(item => ({ productId: String(item?.productId || ''), quantity: Number(item?.quantity) }))
      .filter(item => item.productId && Number.isInteger(item.quantity) && item.quantity > 0);
    if (!items.length) {
      sessionStorage.removeItem(claveCarritoSesion);
      return null;
    }
    return {
      items,
      promoCode: CANAL === 'B2C' && typeof datos.promoCode === 'string' ? codigoNormalizado(datos.promoCode) : null
    };
  } catch (e) {
    return null;
  }
}

function guardarCarritoSesion() {
  try {
    if (!carrito.length) {
      sessionStorage.removeItem(claveCarritoSesion);
      return;
    }
    const datos = {
      version: CARRITO_SESION_VERSION,
      channel: CANAL,
      items: carrito.map(item => ({ productId: String(item.idProd), quantity: item.qty }))
    };
    if (CANAL === 'B2C' && codigoPromocional?.code) datos.promoCode = codigoNormalizado(codigoPromocional.code);
    sessionStorage.setItem(claveCarritoSesion, JSON.stringify(datos));
  } catch (e) {
    // sessionStorage es una mejora opcional: el carrito en memoria sigue vivo.
  }
}

function limpiarCarritoSesion() {
  try { sessionStorage.removeItem(claveCarritoSesion); } catch (e) {}
}



// Productos nuevos (a nivel VARIANTE individual, no grupo): muestran la
// cinta "NUEVO" con estrella en la esquina superior de la card y del modal.
// Poné acá los Id de cada variante nueva (columna "Id" de la hoja Productos,
// NO Id_Grupo). Así se puede agregar una variante nueva (sabor, tamaño, etc.)
// a un producto que ya existía sin marcar todo el grupo como nuevo.
//
// En la card del catálogo la badge se muestra si CUALQUIERA de las
// variantes del grupo es nueva (no parpadea al rotar); en el modal la
// badge se muestra solo cuando la variante seleccionada es nueva.
const NUEVOS_B2C = [
  '563', '564', '565', '566', '567', '568', '569', '570',
  '571', '572', '573', '574', '575', '576', '577', '578',
  '579', '580', '581', '582', '583', '584', '585', '586',
  '587', '588'
];
const NUEVOS_B2B = [
  '532', '484', '541', '523', '515', '533', '534', '535', '536', '537',
  '538', '539', '540', '542', '543', '544', '545', '514', '516', '517',
  '518', '519', '520', '521', '522', '524', '525', '526', '527', '528',
  '529', '530', '531', '512', '513', '307', '308', '311', '312', '313'
];
const NUEVOS = CANAL === 'B2C' ? NUEVOS_B2C : NUEVOS_B2B;

// Orden de exhibición de la landing B2C, separado de la lista completa de Nuevos.
// Arroz parboil, puré Chef, tallarín, crema de leche y azúcar.
const ORDEN_NUEVOS_LANDING_B2C = ['587', '584', '585', '582', '588'];

function esNuevo(idProd) {
  return NUEVOS.includes(String(idProd));
}

// true si alguna variante del grupo es nueva (para la card, que rota y
// no puede andar prendiendo/apagando la badge).
function grupoTieneNuevo(vars) {
  return vars.some(v => esNuevo(v['Id']));
}

// SVG del carrito para el badge icon-only (la bolsita)
const SVG_CARRITO_BADGE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 01-8 0"/></svg>';

// SVG de la estrella para el badge NUEVO
const SVG_ESTRELLA_NUEVO = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 16.8 5.8 21.3l2.4-7.4L2 9.4h7.6z"/></svg>';
const SVG_ESTRELLA_FILTRO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 16.8 5.8 21.3l2.4-7.4L2 9.4h7.6z"/></svg>';

let filtroActivo    = 'Todos';
let filtroSubcat    = null;
let filtroEspecial  = null; // 'nuevos' | 'descuento'
let busquedaActiva  = '';

const FILTROS_ESPECIALES = {
  nuevos: {
    nombre: 'Nuevos',
    titulo: 'Nuevos ingresos',
    icono: SVG_ESTRELLA_FILTRO
  },
  descuento: {
    nombre: 'Descuentos',
    titulo: 'Productos con descuento',
    icono: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 15l6 -6"/><path d="M9 9.5a.5 .5 0 1 0 1 0a.5 .5 0 1 0 -1 0" fill="currentColor"/><path d="M14 14.5a.5 .5 0 1 0 1 0a.5 .5 0 1 0 -1 0" fill="currentColor"/><path d="M5 7.2a2.2 2.2 0 0 1 2.2 -2.2h1a2.2 2.2 0 0 0 1.55 -.64l.7 -.7a2.2 2.2 0 0 1 3.12 0l.7 .7a2.2 2.2 0 0 0 1.55 .64h1a2.2 2.2 0 0 1 2.2 2.2v1a2.2 2.2 0 0 0 .64 1.55l.7 .7a2.2 2.2 0 0 1 0 3.12l-.7 .7a2.2 2.2 0 0 0 -.64 1.55v1a2.2 2.2 0 0 1 -2.2 2.2h-1a2.2 2.2 0 0 0 -1.55 .64l-.7 .7a2.2 2.2 0 0 1 -3.12 0l-.7 -.7a2.2 2.2 0 0 0 -1.55 -.64h-1a2.2 2.2 0 0 1 -2.2 -2.2v-1a2.2 2.2 0 0 0 -.64 -1.55l-.7 -.7a2.2 2.2 0 0 1 0 -3.12l.7 -.7a2.2 2.2 0 0 0 .64 -1.55v-1"/></svg>'
  }
};

// Onboarding del catálogo: se muestra una sola vez por carga de página
// (si el usuario recarga o vuelve a entrar al sitio, se vuelve a mostrar).
let onbMostrado     = false;

// ══ PARSEO ══
function parsePrecio(str) {
  if (!str || str.trim() === '' || str.includes('#')) return null;
  // Formato argentino: $19.680,00 → puntos=miles, coma=decimal
  const clean = str.replace(/[^0-9,.]/g, '');
  const normalizado = clean.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(normalizado);
  return isNaN(n) || n <= 0 ? null : n;
}

function redondearPrecioB2C(precio) {
  if (precio === null || CANAL !== 'B2C') return precio;
  const api = window.MenosVueltasPromotion;
  return api ? api.roundToNearest50(precio) : precio;
}

function formatPrecio(n) {
  if (n === null || n === undefined) return null;
  return '$' + n.toLocaleString('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}


// Precio de lista y precio con descuento de una variante. Si Precio_Promo
// está vacío o no es menor que el de lista, se usa el de lista: así cada
// producto puede tener su propio descuento (o ninguno), independientemente
// de si hay una campaña global activa.
function preciosDe(v) {
  const lista = redondearPrecioB2C(parsePrecio(v['Precio_Venta']));
  const promoPrecio = redondearPrecioB2C(parsePrecio(v['Precio_Promo']));
  const promo = (promoPrecio !== null && promoPrecio < lista) ? promoPrecio : lista;
  return { lista, promo };
}

// Precio por cantidad (descuento por volumen). Mismo criterio que preciosDe:
// Precio_Promo_Mayorista aplica siempre que sea menor al de lista, sin
// depender de si hay campaña global. Se traslada el descuento a propósito
// para que nunca salga más barato comprar de a una que por cantidad.
function preciosCantidadDe(v) {
  const lista = redondearPrecioB2C(parsePrecio(v['Precio_Mayorista']));
  const promoPrecio = redondearPrecioB2C(parsePrecio(v['Precio_Promo_Mayorista']));
  const promo = (promoPrecio !== null && promoPrecio < lista) ? promoPrecio : lista;
  return { lista, promo };
}

// Etiqueta del descuento tal como está cargada en la hoja ("10%", "15%").
// Vacía si el producto no tiene descuento cargado o si Precio_Promo no
// baja realmente el precio (por ejemplo, la promo ya se venció en la
// planilla y los precios volvieron a coincidir).
function etiquetaPromo(v) {
  const pct = (v['promo'] || '').trim();
  if (!pct) return '';
  // Solo mostramos la etiqueta si efectivamente hay una rebaja real
  const p = preciosDe(v);
  if (!(p.lista !== null && p.promo !== null && p.promo < p.lista)) return '';
  return pct.replace(/\s+/g, '') + ' OFF';
}

// true si el producto tiene un descuento que realmente baja el precio.
// Funciona tanto para promos globales como para descuentos puntuales por
// producto, sin depender de promoVigente().
function tienePromo(v) {
  const p = preciosDe(v);
  return p.lista !== null && p.promo !== null && p.promo < p.lista;
}

// Precio de card: el de lista tachado y al lado el de promo.
function htmlPrecioCard(v) {
  const p = preciosDe(v);
  if (p.lista === null) return '';
  if (!(p.promo < p.lista)) return formatPrecio(p.lista);
  return `<span class="precio-viejo">${formatPrecio(p.lista)}</span>` +
         `<span class="precio-promo">${formatPrecio(p.promo)}</span>`;
}

// Precio de modal: igual que el de card más la etiqueta del descuento, que
// acá sí entra sin apretar nada.
function htmlPrecioModal(v) {
  const p = preciosDe(v);
  if (p.lista === null) return '';
  if (!(p.promo < p.lista)) return formatPrecio(p.lista);
  const et = etiquetaPromo(v);
  return `<span class="precio-viejo">${formatPrecio(p.lista)}</span>` +
         `<span class="precio-promo">${formatPrecio(p.promo)}</span>` +
         (et ? `<span class="promo-badge promo-badge--inline">${et}</span>` : '');
}

// Cinta de la esquina superior izquierda de la card.
function badgePromo(etiqueta) {
  const b = document.createElement('span');
  b.className = 'promo-badge';
  b.textContent = etiqueta;
  return b;
}

// Cinta "NUEVO" de la esquina superior derecha (ámbar con estrella).
function badgeNuevo() {
  const b = document.createElement('span');
  b.className = 'badge-nuevo';
  b.innerHTML = SVG_ESTRELLA_NUEVO + 'Nuevo';
  return b;
}

// Badge "en carrito" en forma de ícono: círculo blanco con borde verde y
// la bolsita del súper en verde. Cuando no hay badge de nuevo, este ícono
// sube a la esquina superior derecha (top-right); cuando sí lo hay, queda
// justo debajo (la clase .tiene-nuevo en la card/pm-img lo desplaza).
function badgeCarritoIcono() {
  const b = document.createElement('span');
  b.className = 'card-en-carrito';
  b.innerHTML = SVG_CARRITO_BADGE;
  return b;
}

function actualizarBadgesCarritoGrupo(gid) {
  const estaEnCarrito = carrito.some(item => item.gid === gid);
  document.querySelectorAll('[data-badge-carrito-grupo]').forEach(badge => {
    if (badge.dataset.badgeCarritoGrupo === String(gid)) badge.classList.toggle('visible', estaEnCarrito);
  });
}

// Línea de precio unitario de cada renglón del carrito. Con descuento por
// cantidad activo se tacha el precio unitario (ya con promo) y se muestra el
// de cantidad; si no, se tacha el de lista contra el de promo.
function htmlPrecioItemCarrito(item, aplica) {
  const tachado = v => `<span style="text-decoration:line-through;color:var(--t3);font-size:0.78rem">${formatPrecio(v)}</span>`;
  const fuerte  = v => `<strong style="color:var(--accent-2)">${formatPrecio(v)}</strong>`;

  if (aplica) return `${tachado(item.precio)} ${fuerte(item.precioDto)} c/u`;

  const lista = item.precioLista;
  if (lista != null && item.precio != null && item.precio < lista) {
    return `${tachado(lista)} ${fuerte(item.precio)} c/u`;
  }
  return `${formatPrecio(item.precio)} c/u`;
}

// ══ CARGA DE DATOS ══
async function cargarDatos() {
  try {
    // El build de Vercel copia app.js, styles.css, logo.svg y catalogo.json
    // desde shared/ hacia la raíz de b2b/ y b2c/ (ver vercel.json), así que
    // en producción catalogo.json queda junto a este script — ruta plana.
    const data = await fetch('catalogo.json').then(r => r.json());

    // Blindaje ante cambios de nombre en la primera columna de la hoja
    // "Productos": si el encabezado del Sheets deja de llamarse "Id" (pasó
    // con una columna llamada "f"), el cruce con la tabla de precios se
    // rompía y TODOS los productos quedaban sin precio. Acá se normaliza.
    const ALIAS_ID = ['Id', 'f', 'ID', 'id'];
    const normalizarId = fila => {
      if (fila['Id'] !== undefined && fila['Id'] !== '') return fila;
      const alias = ALIAS_ID.find(k => fila[k] !== undefined && fila[k] !== '');
      if (alias) fila['Id'] = fila[alias];
      return fila;
    };
    (data.productos   || []).forEach(normalizarId);
    (data.precios_b2c || []).forEach(normalizarId);
    (data.precios_b2b || []).forEach(normalizarId);

    data.grupos.forEach(g => {
      grupos[g['Id_Grupo']] = {
        nombre:      g['Nombre_Grupo'],
        marca:       g['Marca'],
        categoria:   g['Categoria'],
        subcategoria: g['Subcategoria']
      };
    });

    // Lookup de precios según el canal de esta página (B2C o B2B)
    const tablaPrecios = CANAL === 'B2B' ? data.precios_b2b : data.precios_b2c;
    const preciosPorId = {};
    (tablaPrecios || []).forEach(p => { preciosPorId[p['Id']] = p; });

    const productos = data.productos.filter(p =>
      p['Activo'] === 'ON' && p[`Cat ${CANAL}`] === 'ON'
    );

    // Mergear precio/descuento en cada producto antes de usarlo en el resto de la app
    let sinPrecio = 0;
    productos.forEach(p => {
      const precio = preciosPorId[p['Id']];
      if (!precio) sinPrecio++;
      // Precio de lista y precio por cantidad, más sus versiones con la promo
      // ya resuelta desde el Sheets. Si un producto no tiene promo cargada,
      // la planilla deja esas columnas vacías y el código usa el de lista.
      p['Precio_Venta']            = precio ? precio['Precio_Venta']            : '';
      p['Uni Dto']                 = precio ? precio['Uni Dto']                 : '';
      p['Dto']                     = precio ? precio['Dto']                     : '';
      p['Precio_Mayorista']        = precio ? precio['Precio_Mayorista']        : '';
      p['promo']                   = precio ? precio['promo']                   : '';
      p['Precio_Promo']            = precio ? precio['Precio_Promo']            : '';
      p['Precio_Promo_Mayorista']  = precio ? precio['Precio_Promo_Mayorista']  : '';
    });

    // Si prácticamente ningún producto encontró precio, casi seguro cambió
    // un encabezado en el Sheets: se avisa en consola para detectarlo rápido.
    if (productos.length && sinPrecio / productos.length > 0.5) {
      console.warn(`[Menos Vueltas] ${sinPrecio}/${productos.length} productos sin precio. ` +
        'Revisá que las hojas "Productos" y "Precios" tengan la columna Id con el mismo nombre.');
    }

    productos.forEach(p => {
      const gid = p['Id_Grupo'];
      if (!catalogo[gid]) catalogo[gid] = [];
      catalogo[gid].push(p);
    });

    renderCatalogo();
  } catch(e) {
    document.getElementById('loading').innerHTML =
      '<div style="color:#e53935;padding:20px">⚠️ Error al cargar el catálogo. Recargá la página.</div>';
    console.error(e);
  }
}

const MQ_MOBILE = window.matchMedia('(max-width: 600px)');

// Categorías desplegadas en el sidebar (se abren solas al elegirlas)
const catsAbiertas = new Set();

// ══ RENDER CATÁLOGO ══
function renderCatalogo() {
  document.getElementById('loading').style.display = 'none';
  construirFiltrosCategorias();
  construirSidebar();
  llenarMegamenu();
  renderGrupos();
  renderNuevosIngresos();
  inicializarCTAsVistaEvento();

  // El QR tiene prioridad sobre cualquier estado temporal de esta pestaña.
  // Ambos flujos esperan al catálogo actual y no restauran navegación ni capas.
  if (!restaurarPedidoDesdeHash()) restaurarCarritoDesdeSesion();
  registrarEventoMetaB2C('init');
}

// Selección editorial B2C; el café conserva la presentación solicitada.
const DESCUENTOS_LANDING_B2C = [
  { grupo: '118', variante: '177' },
  { grupo: '201' },
  { grupo: '316' },
  { grupo: '287' },
  { grupo: '62' }
];

// Selección breve de la landing: descuentos B2C o nuevos B2B.
function renderNuevosIngresos() {
  const cont = document.getElementById('nuevos-grid');
  if (!cont) return;

  cont.innerHTML = '';
  const seccion = document.getElementById('nuevos-ingresos');
  const items = CANAL === 'B2C'
    ? DESCUENTOS_LANDING_B2C.flatMap(({ grupo, variante }) => {
      const vars = catalogo[grupo];
      if (!vars || !vars.some(v => tienePromo(v) && (!variante || String(v.Id) === variante))) return [];
      return [[grupo, vars, variante]];
    })
    : Object.entries(catalogo)
      .filter(([, vars]) => grupoTieneNuevo(vars))
      .sort(([, varsA], [, varsB]) => {
        const indice = vars => Math.min(...vars.filter(v => esNuevo(v['Id']))
          .map(v => NUEVOS.indexOf(String(v['Id']))));
        return indice(varsA) - indice(varsB);
      })
      .slice(0, 5);

  // Ocultar la sección cuando no haya productos elegibles.
  if (!items.length) {
    if (seccion) seccion.style.display = 'none';
    return;
  }
  if (seccion) seccion.style.display = '';

  items.forEach(([gid, vars, variante]) => cont.appendChild(crearCardNuevo(gid, vars, variante)));
  cont.appendChild(crearCardVerTodosNuevos());
}

function crearCardVerTodosNuevos() {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'card card-nuevos-cta';
  card.setAttribute('aria-label', CANAL === 'B2C' ? 'Ver todos los descuentos' : 'Ver todos los nuevos ingresos');
  card.innerHTML = '<span class="nuevos-cta-texto">Ver todos</span>';
  card.addEventListener('click', () => mostrarCatalogoEspecial(CANAL === 'B2C' ? 'descuento' : 'nuevos'));
  return card;
}

// Categorías y subcategorías vienen del catálogo y pueden llegar en cualquier
// orden de inserción. Normalizamos valores vacíos para que una etiqueta nueva
// se ubique de forma predecible sin alterar el orden de los productos.
function compararEtiquetasCatalogo(a, b) {
  const etiquetaA = a == null ? '' : String(a);
  const etiquetaB = b == null ? '' : String(b);
  return etiquetaA.localeCompare(etiquetaB, 'es', { sensitivity: 'base' });
}

function construirFiltrosCategorias() {
  const cont = document.getElementById('filtros');
  // Limpiar excepto "Todos"
  cont.innerHTML = '';

  Object.entries(FILTROS_ESPECIALES).forEach(([tipo, filtro]) => {
    const btn = document.createElement('button');
    btn.className = `filtro-btn filtro-btn--especial filtro-btn--${tipo}` +
                    (filtroEspecial === tipo ? ' active' : '');
    btn.dataset.especial = tipo;
    btn.innerHTML = `<span class="filtro-btn-icono" aria-hidden="true">${filtro.icono}</span>${filtro.nombre}`;
    btn.onclick = () => setFiltroEspecial(tipo, btn);
    cont.appendChild(btn);
  });

  const btnTodos = document.createElement('button');
  btnTodos.className = 'filtro-btn' + (!filtroEspecial && filtroActivo === 'Todos' ? ' active' : '');
  btnTodos.dataset.cat = 'Todos';
  btnTodos.textContent = 'Todos';
  btnTodos.onclick = () => setFiltroCategoria('Todos', btnTodos);
  cont.appendChild(btnTodos);

  const cats = new Set();
  Object.values(catalogo).forEach(vars => {
    const g = grupos[vars[0]['Id_Grupo']] || {};
    const cat = g.categoria || vars[0]['Categoria'] || '';
    if (cat) cats.add(cat);
  });

  [...cats].sort(compararEtiquetasCatalogo).forEach(cat => {
    const btn = document.createElement('button');
    btn.className = 'filtro-btn' + (!filtroEspecial && filtroActivo === cat ? ' active' : '');
    btn.dataset.cat = cat;
    btn.textContent = cat;
    btn.onclick = () => setFiltroCategoria(cat, btn);
    cont.appendChild(btn);
  });
}

function setFiltroCategoria(cat, btn) {
  filtroActivo = cat;
  filtroSubcat = null;
  filtroEspecial = null;
  // Limpiar búsqueda al navegar por categorías
  busquedaActiva = '';
  document.getElementById('buscador').value = '';
  actualizarEstadoFiltros();
  renderSubfiltros();
  renderGrupos();
  actualizarHistorialUiActual();
}

function setFiltroEspecial(tipo, btn) {
  filtroEspecial = tipo;
  filtroActivo = 'Todos';
  filtroSubcat = null;
  catsAbiertas.clear();
  busquedaActiva = '';
  document.getElementById('buscador').value = '';
  actualizarEstadoFiltros();
  renderSubfiltros();
  renderGrupos();
  actualizarHistorialUiActual();
}

function actualizarEstadoFiltros() {
  document.querySelectorAll('.filtro-btn').forEach(btn => {
    const activo = btn.dataset.especial
      ? btn.dataset.especial === filtroEspecial
      : !filtroEspecial && btn.dataset.cat === filtroActivo;
    btn.classList.toggle('active', activo);
  });
}

function renderSubfiltros() {
  const wrap = document.getElementById('subfiltrosWrap');
  const cont = document.getElementById('subfiltros');
  cont.innerHTML = '';

  if (filtroEspecial || filtroActivo === 'Todos') {
    wrap.classList.remove('visible');
    return;
  }

  const subs = new Set();
  Object.values(catalogo).forEach(vars => {
    const g = grupos[vars[0]['Id_Grupo']] || {};
    const cat = g.categoria    || vars[0]['Categoria']    || '';
    const sub = g.subcategoria || vars[0]['Subcategoria'] || '';
    if (cat === filtroActivo && sub) subs.add(sub);
  });

  if (!subs.size) {
    wrap.classList.remove('visible');
    return;
  }

  wrap.classList.add('visible');

  const btnTodos = document.createElement('button');
  btnTodos.className = 'subfiltro-btn' + (!filtroSubcat ? ' active' : '');
  btnTodos.textContent = 'Todos';
  btnTodos.onclick = () => setFiltroSubcat(null);
  cont.appendChild(btnTodos);

  [...subs].sort(compararEtiquetasCatalogo).forEach(sub => {
    const btn = document.createElement('button');
    btn.className = 'subfiltro-btn' + (filtroSubcat === sub ? ' active' : '');
    btn.textContent = sub;
    btn.onclick = () => setFiltroSubcat(sub);
    cont.appendChild(btn);
  });
}

function setFiltroSubcat(sub) {
  filtroSubcat = sub;
  filtroEspecial = null;
  // Limpiar búsqueda al navegar por subcategorías
  busquedaActiva = '';
  document.getElementById('buscador').value = '';
  actualizarEstadoFiltros();
  renderSubfiltros();
  renderGrupos();
  actualizarHistorialUiActual();
}

function getGruposFiltrados() {
  return Object.entries(catalogo).filter(([gid, vars]) => {
    const g = grupos[gid] || {};
    const cat = g.categoria    || vars[0]['Categoria']    || '';
    const sub = g.subcategoria || vars[0]['Subcategoria'] || '';
    const nombre = g.nombre    || vars[0]['Producto']     || '';
    const marca  = g.marca     || vars[0]['Marca']        || '';
    const tags   = vars.map(v => v['Tags'] || '').join(' ');

    // Búsqueda siempre global — ignora filtros de categoría y subcategoría
    // Normaliza acentos para que "limon" encuentre "limón"
    if (busquedaActiva) {
      const norm = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      const q = norm(busquedaActiva);
      const texto = norm(`${nombre} ${marca} ${cat} ${sub} ${tags}`);
      return texto.includes(q);
    }

    if (filtroEspecial === 'nuevos') return grupoTieneNuevo(vars);
    if (filtroEspecial === 'descuento') return vars.some(v => tienePromo(v));

    if (filtroActivo !== 'Todos' && cat !== filtroActivo) return false;
    if (filtroSubcat && sub !== filtroSubcat) return false;
    return true;
  });
}

function gruposOrdenables(items) {
  return items.map(([gid, vars]) => ({
    id: gid,
    nombre: grupos[gid]?.nombre || vars[0]['Producto'] || '',
    marca: grupos[gid]?.marca || vars[0]['Marca'] || '',
    item: [gid, vars]
  }));
}

function ordenarGruposAlfabeticamente(items) {
  return OrdenEditorialCatalogo.sortGroups({
    groups: gruposOrdenables(items),
    configuration: {}
  }).map(group => group.item);
}

function ordenarGruposSeccion(items, category, subcategory) {
  return OrdenEditorialCatalogo.sortGroups({
    channel: CANAL,
    category,
    subcategory,
    groups: gruposOrdenables(items)
  }).map(group => group.item);
}

function renderGrupos() {
  // Limpiar todos los timers de rotación antes de reconstruir el grid,
  // así no quedan intervalos "fantasma" corriendo sobre cards viejas
  Object.values(rotaciones).forEach(r => { if (r.timer) clearInterval(r.timer); });

  const cont = document.getElementById('catalogo');
  cont.innerHTML = '';

  const filtrados = getGruposFiltrados();

  // El sidebar refleja qué categoría/subcategoría está activa
  construirSidebar();
  actualizarEncabezadoCatalogo(filtrados.length);

  if (!filtrados.length) {
    cont.innerHTML = '<div class="empty-msg">No se encontraron productos 🔍</div>';
    return;
  }

  // Agrupar por cat → subcat
  const porSeccion = {};
  filtrados.forEach(([gid, vars]) => {
    const g = grupos[gid] || {};
    const cat = g.categoria    || vars[0]['Categoria']    || 'Otros';
    const sub = g.subcategoria || vars[0]['Subcategoria'] || '';
    const key = cat + '|||' + sub;
    if (!porSeccion[key]) porSeccion[key] = { cat, sub, items: [] };
    porSeccion[key].items.push([gid, vars]);
  });

  Object.values(porSeccion)
    .sort((a, b) => {
      const porCategoria = compararEtiquetasCatalogo(a.cat, b.cat);
      return porCategoria || compararEtiquetasCatalogo(a.sub, b.sub);
    })
    .forEach(({ sub, cat, items }) => {
    // Búsqueda y filtros especiales conservan su orden anterior. La navegación
    // normal comparte esta misma colección entre el riel mobile y la grilla.
    const usarOrdenEditorial = !busquedaActiva && !filtroEspecial;
    items = usarOrdenEditorial ? ordenarGruposSeccion(items, cat, sub) : ordenarGruposAlfabeticamente(items);

    // El título "clásico" (línea gris con la subcategoría) solo se usa en la
    // grilla; los rieles de mobile tienen su propio encabezado. Y si el
    // usuario ya está dentro de esa subcategoría, el título repetiría lo
    // que dice el encabezado grande: se omite.
    const tituloRedundante = filtroSubcat && !busquedaActiva;
    if (!usarRieles() && !tituloRedundante) {
      const titulo = document.createElement('div');
      titulo.className = 'seccion-titulo';
      titulo.textContent = sub || cat;
      cont.appendChild(titulo);
    }

    // ── Mobile: riel horizontal por subcategoría ──
    // Con 500+ productos, la grilla vertical obliga a un scroll infinito.
    // En mobile cada subcategoría se convierte en un carrusel horizontal con
    // todos sus productos: se recorre la sección que interesa deslizando y
    // se pasa a la siguiente scrolleando hacia abajo.
    if (usarRieles()) {
      const sec = document.createElement('section');
      sec.className = 'riel-sec';

      // ── Encabezado ──
      // Marca de color + nombre grande de la subcategoría, con la categoría
      // madre como "breadcrumb" chiquito arriba y el conteo a la derecha.
      const head = document.createElement('div');
      head.className = 'riel-head';
      head.innerHTML = `
        <span class="riel-head-marca" aria-hidden="true"></span>
        <div class="riel-head-txt">
          <span class="riel-head-cat"></span>
          <h3 class="riel-head-titulo"></h3>
        </div>
        <span class="riel-head-cuenta"></span>`;
      head.querySelector('.riel-head-cat').textContent = cat;
      head.querySelector('.riel-head-titulo').textContent = sub || cat;
      head.querySelector('.riel-head-cuenta').textContent =
        items.length === 1 ? '1 producto' : `${items.length} productos`;
      sec.appendChild(head);

      // ── Riel + indicadores de desplazamiento ──
      const wrap = document.createElement('div');
      wrap.className = 'riel-wrap';

      const riel = document.createElement('div');
      riel.className = 'riel';
      items.forEach(([gid, vars]) => riel.appendChild(crearCard(gid, vars)));

      // Chevrons laterales: son solo una señal visual de que hay más
      // productos para ese lado. A propósito NO son botones (no se pueden
      // tocar): la forma de moverse es deslizando.
      const mkFlecha = (dir) => {
        const f = document.createElement('span');
        f.className = 'riel-flecha riel-flecha-' + (dir > 0 ? 'der' : 'izq');
        f.setAttribute('aria-hidden', 'true');
        f.innerHTML = dir > 0
          ? '<svg viewBox="0 0 20 20" fill="none"><path d="M8 4l6 6-6 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
          : '<svg viewBox="0 0 20 20" fill="none"><path d="M12 4l-6 6 6 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        return f;
      };
      const flechaIzq = mkFlecha(-1);
      const flecha = mkFlecha(1);

      wrap.append(riel, flechaIzq, flecha);
      sec.appendChild(wrap);
      cont.appendChild(sec);

      conectarIndicadoresRiel(wrap, riel);
      return;
    }

    const grid = document.createElement('div');
    grid.className = 'grid';
    items.forEach(([gid, vars]) => grid.appendChild(crearCard(gid, vars)));
    cont.appendChild(grid);
    });
}

// ¿Corresponde mostrar el catálogo como rieles horizontales?
// Solo en mobile, mientras se está "explorando": si hay una búsqueda activa
// o el usuario ya entró a una subcategoría puntual, se muestra la grilla
// completa de siempre.
function usarRieles() {
  return MQ_MOBILE.matches && !busquedaActiva && !filtroSubcat;
}

// Mantiene sincronizados los indicadores de un riel: sombra/flecha a la
// derecha mientras queden productos por ver, sombra a la izquierda cuando
// ya se desplazó.
function conectarIndicadoresRiel(wrap, riel) {
  const actualizar = () => {
    const max = riel.scrollWidth - riel.clientWidth;
    if (max <= 4) {
      wrap.classList.remove('hay-mas', 'hay-antes');
      return;
    }
    const x = riel.scrollLeft;
    wrap.classList.toggle('hay-mas', x < max - 4);
    wrap.classList.toggle('hay-antes', x > 4);
  };

  riel.addEventListener('scroll', () => {
    if (riel._rafPend) return;
    riel._rafPend = true;
    requestAnimationFrame(() => { riel._rafPend = false; actualizar(); });
  }, { passive: true });

  // El scrollWidth recién es correcto cuando cargaron las imágenes.
  // Además se fuerza el arranque en 0: si el navegador aplica el snap antes
  // de tiempo, el riel puede quedar corrido unos píxeles y mostrar la sombra
  // y la flecha izquierda sin que el usuario haya deslizado nada.
  riel.scrollLeft = 0;
  requestAnimationFrame(() => { riel.scrollLeft = 0; actualizar(); });
  setTimeout(actualizar, 600);
  setTimeout(actualizar, 1800);
  window.addEventListener('resize', actualizar);
}

// Al girar el teléfono o cambiar de breakpoint hay que rearmar el catálogo
// (rieles ⇄ grilla).
MQ_MOBILE.addEventListener('change', () => {
  if (document.getElementById('catalogo')?.childElementCount) renderGrupos();
});

// ══════════════════════════════════════════════════════
//  SIDEBAR DE CATEGORÍAS (escritorio)
//  En pantalla ancha la navegación deja de ser una fila de chips y pasa a
//  una columna fija: categorías + subcategorías siempre visibles, con el
//  conteo de productos de cada una. En mobile el sidebar se oculta por CSS.
// ══════════════════════════════════════════════════════
// Iconos de categoría: los mismos que usa la sección "Categorías
// principales" de la landing, para que la navegación hable un solo idioma
// visual. Se guardan solo los <path> internos; el <svg> lo arma getIconoCat.
const ICONOS_CAT = {
  'Almacen': '<path d="M3 9l1-5h16l1 5"/><path d="M4 9h16v10a1 1 0 01-1 1H5a1 1 0 01-1-1V9z"/><line x1="9" y1="13" x2="15" y2="13"/>',
  'Desayuno y Mediatarde': '<g transform="translate(1,2)"><path d="M3 8h14v6a4 4 0 01-4 4H7a4 4 0 01-4-4V8z"/><path d="M17 9h2a2 2 0 012 2v1a2 2 0 01-2 2h-2"/><line x1="6" y1="2" x2="6" y2="5"/><line x1="10" y1="2" x2="10" y2="5"/><line x1="14" y1="2" x2="14" y2="5"/></g>',
  'Higiene Personal': '<path d="M4 12h16a1 1 0 011 1v3a4 4 0 01-4 4H7a4 4 0 01-4-4v-3a1 1 0 011-1z"/><path d="M6 12V5a2 2 0 012-2h3v2.25"/><path d="M4 21l1-1.5"/><path d="M20 21l-1-1.5"/>',
  'Hogar y Ferreteria': '<path d="M3 11l9-8 9 8"/><path d="M5 10v10a1 1 0 001 1h12a1 1 0 001-1V10"/><path d="M9 21v-6h6v6"/>',
  'Limpieza': '<path d="M4 12a2 2 0 012-2h4a2 2 0 012 2v7a2 2 0 01-2 2H6a2 2 0 01-2-2v-7"/><path d="M6 10V6a1 1 0 011-1h2a1 1 0 011 1v4"/><path d="M15 7h.01"/><path d="M18 9h.01"/><path d="M18 5h.01"/><path d="M21 3h.01"/><path d="M21 7h.01"/><path d="M21 11h.01"/><path d="M10 7h1"/>',
  'Snacks y Golosinas': '<path d="M7.05 11.293l4.243-4.243a2 2 0 012.828 0l2.829 2.83a2 2 0 010 2.828l-4.243 4.243a2 2 0 01-2.828 0l-2.829-2.831a2 2 0 010-2.828"/><path d="M16.243 9.172l3.086-.772a1.5 1.5 0 00.697-2.516l-2.216-2.217a1.5 1.5 0 00-2.44.47l-1.248 2.913"/><path d="M9.172 16.243l-.772 3.086a1.5 1.5 0 01-2.516.697l-2.217-2.216a1.5 1.5 0 01.47-2.44l2.913-1.248"/>',
  // Genérico (bolsa) para "Todo el catálogo" y cualquier categoría nueva
  '_default': '<path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 01-8 0"/>'
};

// Normaliza acentos para que "Almacén" encuentre la clave "Almacen".
function getIconoCat(cat) {
  const sinAcentos = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
  const clave = Object.keys(ICONOS_CAT).find(k =>
    sinAcentos(k).toLowerCase() === sinAcentos(cat || '').toLowerCase());
  const paths = ICONOS_CAT[clave] || ICONOS_CAT['_default'];
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
    stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

function contarPorCategoria() {
  const porCat = {}, porSub = {};
  let nuevos = 0, descuentos = 0;
  Object.entries(catalogo).forEach(([gid, vars]) => {
    const g = grupos[gid] || {};
    const cat = g.categoria    || vars[0]['Categoria']    || 'Otros';
    const sub = g.subcategoria || vars[0]['Subcategoria'] || '';
    porCat[cat] = (porCat[cat] || 0) + 1;
    const k = cat + '|||' + sub;
    porSub[k] = (porSub[k] || 0) + 1;
    if (grupoTieneNuevo(vars)) nuevos++;
    if (vars.some(v => tienePromo(v))) descuentos++;
  });
  return { porCat, porSub, nuevos, descuentos };
}

function construirSidebar() {
  const nav = document.getElementById('catNav');
  if (!nav) return;
  nav.innerHTML = '';

  const { porCat, porSub, nuevos, descuentos } = contarPorCategoria();
  const total = Object.keys(catalogo).length;

  Object.entries(FILTROS_ESPECIALES).forEach(([tipo, filtro]) => {
    const cantidad = tipo === 'nuevos' ? nuevos : descuentos;
    const btn = document.createElement('button');
    btn.className = `cat-nav-btn cat-nav-btn--especial cat-nav-btn--${tipo}` +
                    (filtroEspecial === tipo && !busquedaActiva ? ' active' : '');
    btn.innerHTML = `<span class="cat-nav-icono">${filtro.icono}</span>
      <span class="cat-nav-txt">${filtro.nombre}</span>
      <span class="cat-nav-num">${cantidad}</span>`;
    btn.onclick = () => setFiltroEspecial(tipo);
    nav.appendChild(btn);
  });

  // "Todo el catálogo"
  const btnTodos = document.createElement('button');
  btnTodos.className = 'cat-nav-btn' + (!filtroEspecial && filtroActivo === 'Todos' && !busquedaActiva ? ' active' : '');
  btnTodos.innerHTML = `<span class="cat-nav-icono">${getIconoCat('_default')}</span>
    <span class="cat-nav-txt">Todo el catálogo</span>
    <span class="cat-nav-num">${total}</span>`;
  btnTodos.onclick = () => {
    catsAbiertas.clear();
    setFiltroCategoria('Todos', document.querySelector('.filtro-btn[data-cat="Todos"]'));
  };
  nav.appendChild(btnTodos);

  Object.keys(porCat).sort(compararEtiquetasCatalogo).forEach(cat => {
    const abierta = catsAbiertas.has(cat);

    const btn = document.createElement('button');
    btn.className = 'cat-nav-btn' + (!filtroEspecial && filtroActivo === cat && !filtroSubcat ? ' active' : '')
                                  + (filtroActivo === cat ? ' en-rama' : '');
    btn.innerHTML = `<span class="cat-nav-icono">${getIconoCat(cat)}</span>
      <span class="cat-nav-txt">${cat}</span>
      <span class="cat-nav-num">${porCat[cat]}</span>
      <span class="cat-nav-chevron${abierta ? ' abierto' : ''}">
        <svg viewBox="0 0 20 20" fill="none"><path d="M6 8l4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </span>`;
    btn.onclick = () => {
      // Elegir la categoría siempre la despliega; volver a tocarla la pliega.
      if (filtroActivo === cat && !filtroSubcat && abierta) {
        catsAbiertas.delete(cat);
        construirSidebar();
        return;
      }
      catsAbiertas.clear();
      catsAbiertas.add(cat);
      setFiltroCategoria(cat, document.querySelector(`.filtro-btn[data-cat="${CSS.escape(cat)}"]`));
    };
    nav.appendChild(btn);

    const subs = Object.keys(porSub)
      .filter(k => k.startsWith(cat + '|||'))
      .map(k => k.split('|||')[1])
      .filter(Boolean)
      .sort(compararEtiquetasCatalogo);

    if (!subs.length) return;

    const grupo = document.createElement('div');
    grupo.className = 'cat-nav-subs' + (abierta ? ' abierto' : '');
    subs.forEach(sub => {
      const s = document.createElement('button');
      s.className = 'cat-nav-sub' + (filtroActivo === cat && filtroSubcat === sub ? ' active' : '');
      s.innerHTML = `<span class="cat-nav-txt">${sub}</span>
        <span class="cat-nav-num">${porSub[cat + '|||' + sub]}</span>`;
      s.onclick = () => {
        catsAbiertas.clear();
        catsAbiertas.add(cat);
        filtroActivo = cat;
        filtroEspecial = null;
        busquedaActiva = '';
        const input = document.getElementById('buscador');
        if (input) input.value = '';
        actualizarEstadoFiltros();
        setFiltroSubcat(filtroSubcat === sub ? null : sub);
      };
      grupo.appendChild(s);
    });
    nav.appendChild(grupo);
  });
}

// Encabezado de la grilla: breadcrumb, título y cantidad de resultados.
function actualizarEncabezadoCatalogo(cantidad) {
  const crumb  = document.getElementById('catalogoCrumb');
  const h1     = document.getElementById('catalogoH1');
  const cuenta = document.getElementById('catalogoCuenta');
  if (!h1) return;

  let titulo, ruta;
  if (busquedaActiva) {
    titulo = `Resultados para “${busquedaActiva}”`;
    ruta = ['Catálogo', 'Búsqueda'];
  } else if (filtroEspecial) {
    titulo = FILTROS_ESPECIALES[filtroEspecial].titulo;
    ruta = ['Catálogo', FILTROS_ESPECIALES[filtroEspecial].titulo];
  } else if (filtroSubcat) {
    titulo = filtroSubcat;
    ruta = ['Catálogo', filtroActivo, filtroSubcat];
  } else if (filtroActivo && filtroActivo !== 'Todos') {
    titulo = filtroActivo;
    ruta = ['Catálogo', filtroActivo];
  } else {
    titulo = 'Catálogo completo';
    ruta = ['Catálogo'];
  }

  h1.textContent = titulo;
  cuenta.textContent = cantidad === 1 ? '1 producto' : `${cantidad} productos`;

  crumb.innerHTML = '';
  ruta.forEach((paso, i) => {
    if (i > 0) {
      const sep = document.createElement('span');
      sep.className = 'catalogo-crumb-sep';
      sep.textContent = '›';
      crumb.appendChild(sep);
    }
    const esUltimo = i === ruta.length - 1;
    const el = document.createElement(esUltimo ? 'span' : 'button');
    el.className = 'catalogo-crumb-paso' + (esUltimo ? ' actual' : '');
    el.textContent = paso;
    if (!esUltimo) {
      const destino = i === 0 ? 'Todos' : paso;
      el.onclick = () => {
        catsAbiertas.clear();
        if (destino !== 'Todos') catsAbiertas.add(destino);
        setFiltroCategoria(destino, document.querySelector(`.filtro-btn[data-cat="${CSS.escape(destino)}"]`));
      };
    }
    crumb.appendChild(el);
  });
}

// ══ CARD ══
function getEmoji(cat) {
  const map = {
    'Almacen': '🥫', 'Almacén': '🥫', 'Limpieza': '🧽', 'Higiene Personal': '🧴',
    'Snacks y Golosinas': '🍬', 'Desayuno y Mediatarde': '☕',
    'Hogar y Ferreteria': '🔧', 'Hogar y Ferretería': '🔧'
  };
  return map[cat] || '📦';
}

function buildVarianteLabel(v, vars) {
  const partes = [];
  if (v['Label_Variante']) partes.push(v['Label_Variante']);
  if (v['Label_Tamaño'])   partes.push(v['Label_Tamaño']);
  // Si el tamaño no varía entre variantes (no hay Label_Tamaño), igual hay
  // que mostrarlo: el usuario necesita saber qué tamaño está comprando,
  // tenga o no el producto variantes de otro tipo (color, sabor, etc.).
  else if (v['Tamaño'] && v['UM']) partes.push(`${v['Tamaño']} ${v['UM']}`);
  return partes.join(' · ');
}

// Card de landing: representa la variante elegible y abre su detalle en el catálogo.
function crearCardNuevo(gid, vars, variantePreferida) {
  const g = grupos[gid] || {};
  const nombre = g.nombre || vars[0]['Producto'] || 'Producto';
  const marca  = g.marca  || vars[0]['Marca']    || '';
  const cat    = g.categoria || vars[0]['Categoria'] || '';
  const v = vars.find(variante => CANAL === 'B2C' ? tienePromo(variante) && (!variantePreferida || String(variante.Id) === variantePreferida) : esNuevo(variante['Id'])) || vars[0];

  const precio    = preciosDe(v).promo;
  const precioDto = preciosCantidadDe(v).promo;
  const uniDto    = parseInt(v['Uni Dto']) || 0;
  const hayDto    = uniDto > 0 && precioDto !== null;

  const card = document.createElement('div');
  card.className = 'card card-nuevo' + (CANAL === 'B2B' ? ' tiene-nuevo' : '');
  card.addEventListener('click', () => mostrarCatalogoEspecial(CANAL === 'B2C' ? 'descuento' : 'nuevos', gid, CANAL === 'B2C' ? String(v.Id) : undefined));

  const imgWrap = document.createElement('div');
  imgWrap.className = 'card-img-wrap';
  const placeholder = document.createElement('div');
  placeholder.className = 'card-img-placeholder';
  placeholder.textContent = getEmoji(cat);
  imgWrap.appendChild(placeholder);

  const url = v['Imagen'] && v['Imagen'].trim() ? v['Imagen'].trim() : null;
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = nombre;
    img.onload = () => { placeholder.style.display = 'none'; };
    img.onerror = () => { img.remove(); };
    imgWrap.appendChild(img);
  }

  const body = document.createElement('div');
  body.className = 'card-body';

  const marcaEl = document.createElement('div');
  marcaEl.className = 'card-marca';
  marcaEl.textContent = marca;

  const nombreEl = document.createElement('div');
  nombreEl.className = 'card-nombre';
  nombreEl.textContent = nombre;

  const vlabelEl = document.createElement('div');
  vlabelEl.className = 'card-variante-label';
  vlabelEl.textContent = buildVarianteLabel(v, vars);

  const vprecioEl = document.createElement('div');
  if (precio !== null) {
    vprecioEl.className = 'card-precio';
    vprecioEl.innerHTML = htmlPrecioCard(v);
  } else {
    vprecioEl.textContent = 'Precio a confirmar';
    vprecioEl.className = 'card-precio sin-precio';
  }

  body.append(marcaEl, nombreEl, vlabelEl, vprecioEl);

  if (productoNoDisponible(v)) {
    const disponibilidadEl = document.createElement('p');
    disponibilidadEl.className = 'producto-no-disponible';
    disponibilidadEl.textContent = DisponibilidadPublica.message;
    body.appendChild(disponibilidadEl);
  }

  if (hayDto) {
    const vprecioDtoEl = document.createElement('div');
    vprecioDtoEl.className = 'card-precio-dto';
    // El precio por cantidad ya viene con la promo aplicada: mostrar también
    // su valor anterior sería demasiada información para una card.
    vprecioDtoEl.innerHTML = `<strong>${formatPrecio(precioDto)}</strong> ${uniDto} o más`;
    body.appendChild(vprecioDtoEl);
  }

  card.append(imgWrap, body);

  // Badges sobre la imagen: promo, nuevo y carrito, todos dentro del imgWrap
  const etDest = etiquetaPromo(v);
  if (etDest && tienePromo(v)) {
    imgWrap.classList.add('tiene-promo');
    imgWrap.appendChild(badgePromo(etDest));
  }
  if (CANAL === 'B2B') {
    imgWrap.classList.add('tiene-nuevo');
    imgWrap.appendChild(badgeNuevo());
  }

  return card;
}

function crearCard(gid, vars) {
  const g = grupos[gid] || {};
  const nombre = g.nombre || vars[0]['Producto'] || 'Producto';
  const marca  = g.marca  || vars[0]['Marca']    || '';
  const cat    = g.categoria || vars[0]['Categoria'] || '';
  // Estado inicial de la badge NUEVO: lo marca la primera variante, después
  // al rotar se va actualizando solo (igual que en el modal).
  const nuevo  = esNuevo(vars[0]['Id']);

  const card = document.createElement('div');
  card.className = 'card';
  card.id = `card-${gid}`;
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `Ver detalle de ${nombre}`);

  // ── Imagen ──
  const imgWrap = document.createElement('div');
  imgWrap.className = 'card-img-wrap' + (nuevo ? ' tiene-nuevo' : '');

  const placeholder = document.createElement('div');
  placeholder.className = 'card-img-placeholder';
  placeholder.textContent = getEmoji(cat);

  const img = document.createElement('img');
  img.style.display = 'none';
  imgWrap.append(placeholder, img);

  // Dots de variante
  if (vars.length > 1) {
    const dots = document.createElement('div');
    dots.className = 'variante-dots';
    dots.id = `dots-${gid}`;
    vars.forEach((_, i) => {
      const d = document.createElement('div');
      d.className = 'variante-dot' + (i === 0 ? ' active' : '');
      dots.appendChild(d);
    });
    imgWrap.appendChild(dots);
  }

  // ── Badges sobre la imagen (promo izq, nuevo der, carrito der abajo) ──
  // Todas las badges viven DENTRO de .card-img-wrap (que tiene
  // position:relative) para que el posicionamiento y el z-index sean
  // iguales que en el .pm-img del modal — y para que la lógica de
  // prender/apagar la badge NUEVO al rotar variantes funcione con el
  // mismo código que usa el modal.

  // Badge carrito (círculo blanco con borde verde, bolista)
  const badgeCarrito = badgeCarritoIcono();
  badgeCarrito.id = `badge-${gid}`;

  // ── Body ──
  const body = document.createElement('div');
  body.className = 'card-body';

  const marcaEl = document.createElement('div');
  marcaEl.className = 'card-marca';
  marcaEl.textContent = marca;

  const nombreEl = document.createElement('div');
  nombreEl.className = 'card-nombre';
  nombreEl.textContent = nombre;

  const vlabelEl = document.createElement('div');
  vlabelEl.className = 'card-variante-label';
  vlabelEl.id = `vlabel-${gid}`;

  const vprecioEl = document.createElement('div');
  vprecioEl.id = `vprecio-${gid}`;

  const vprecioDtoEl = document.createElement('div');
  vprecioDtoEl.className = 'card-precio-dto';
  vprecioDtoEl.id = `vprecio-dto-${gid}`;
  vprecioDtoEl.style.display = 'none';

  const disponibilidadEl = document.createElement('p');
  disponibilidadEl.className = 'producto-no-disponible';
  disponibilidadEl.id = `vdisponible-${gid}`;
  disponibilidadEl.hidden = !productoNoDisponible(vars[0]);
  disponibilidadEl.textContent = DisponibilidadPublica.message;

  body.append(marcaEl, nombreEl, vlabelEl, vprecioEl, vprecioDtoEl, disponibilidadEl);

  card.append(imgWrap, body);

  // Cinta de promo (arriba a la izquierda). Se decide con la primera
  // variante porque el porcentaje de descuento es el mismo para todas.
  const etCard = etiquetaPromo(vars[0]);
  const hayPromoCard = etCard && tienePromo(vars[0]);
  if (hayPromoCard) {
    imgWrap.classList.add('tiene-promo');
    imgWrap.appendChild(badgePromo(etCard));
  }

  // Cinta NUEVO: solo si la primera variante es nueva. Al rotar se
  // agrega/quita según corresponda (misma lógica que el modal).
  if (nuevo) imgWrap.appendChild(badgeNuevo());

  // Ícono de carrito
  imgWrap.appendChild(badgeCarrito);

  // Inicializar vista con variante 0
  if (rotaciones[gid]?.timer) clearInterval(rotaciones[gid].timer);
  rotaciones[gid] = { indexActual: 0, timer: null };
  actualizarVistaCerrada(gid, vars, 0, img, vlabelEl, vprecioEl, vprecioDtoEl, false);

  // Rotación automática si hay múltiples variantes
  if (vars.length > 1) iniciarRotacion(gid, vars, img, vlabelEl, vprecioEl, vprecioDtoEl);

  // Click: abre el detalle en una ventana centrada (modal). Antes la card
  // se expandía en el lugar, lo que en mobile descolocaba todo el catálogo.
  const abrirDetalle = event => abrirModalProducto(gid, vars, 0, event.currentTarget);
  card.addEventListener('click', abrirDetalle);
  card.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    abrirDetalle(event);
  });

  return card;
}

function configuracionVistasEventoB2C() {
  if (CANAL !== 'B2C' || typeof window === 'undefined') return {};
  return window.VISTAS_EVENTO_B2C || {};
}

function definicionVistaEvento(idEvento) {
  return configuracionVistasEventoB2C()[String(idEvento)] || null;
}

function gruposElegiblesVistaEvento(definicion) {
  return VistaEventoB2C.eligibleGroupIds(definicion, new Set(Object.keys(catalogo)));
}

function idSeguroEvento(valor) {
  return String(valor).replace(/[^a-zA-Z0-9_-]/g, '-');
}

function crearCardEvento(idEvento, gid, vars) {
  const g = grupos[gid] || {};
  const primera = vars[0];
  const nombre = g.nombre || primera['Producto'] || 'Producto';
  const marca = g.marca || primera['Marca'] || '';
  const categoria = g.categoria || primera['Categoria'] || '';
  const precio = preciosDe(primera).promo;
  const precioCantidad = preciosCantidadDe(primera).promo;
  const unidadesCantidad = parseInt(primera['Uni Dto']) || 0;

  const card = document.createElement('article');
  card.className = 'card event-card';
  card.id = `event-card-${idSeguroEvento(idEvento)}-${gid}`;
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `Ver detalle de ${nombre}`);

  const imagen = document.createElement('div');
  imagen.className = 'card-img-wrap' + (grupoTieneNuevo(vars) ? ' tiene-nuevo' : '');
  const placeholder = document.createElement('div');
  placeholder.className = 'card-img-placeholder';
  placeholder.textContent = getEmoji(categoria);
  imagen.appendChild(placeholder);

  const url = primera['Imagen'] && primera['Imagen'].trim() ? primera['Imagen'].trim() : null;
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = nombre;
    img.onload = () => { placeholder.style.display = 'none'; };
    img.onerror = () => { img.remove(); };
    imagen.appendChild(img);
  }

  const etiqueta = etiquetaPromo(primera);
  if (etiqueta && tienePromo(primera)) {
    imagen.classList.add('tiene-promo');
    imagen.appendChild(badgePromo(etiqueta));
  }
  if (grupoTieneNuevo(vars)) imagen.appendChild(badgeNuevo());
  const badgeCarrito = badgeCarritoIcono();
  badgeCarrito.dataset.badgeCarritoGrupo = gid;
  if (carrito.some(item => item.gid === gid)) badgeCarrito.classList.add('visible');
  imagen.appendChild(badgeCarrito);

  const cuerpo = document.createElement('div');
  cuerpo.className = 'card-body';
  const marcaEl = document.createElement('div');
  marcaEl.className = 'card-marca';
  marcaEl.textContent = marca;
  const nombreEl = document.createElement('div');
  nombreEl.className = 'card-nombre';
  nombreEl.textContent = nombre;
  const variante = document.createElement('div');
  variante.className = 'card-variante-label';
  variante.textContent = buildVarianteLabel(primera, vars);
  const precioEl = document.createElement('div');
  precioEl.className = 'card-precio' + (precio === null ? ' sin-precio' : '');
  if (precio === null) precioEl.textContent = 'Precio a confirmar';
  else precioEl.innerHTML = htmlPrecioCard(primera);
  cuerpo.append(marcaEl, nombreEl, variante, precioEl);

  if (unidadesCantidad > 0 && precioCantidad !== null) {
    const cantidad = document.createElement('div');
    cantidad.className = 'card-precio-dto';
    cantidad.innerHTML = `<strong>${formatPrecio(precioCantidad)} c/u</strong> ${unidadesCantidad} o más`;
    cuerpo.appendChild(cantidad);
  }
  if (productoNoDisponible(primera)) {
    const disponibilidad = document.createElement('p');
    disponibilidad.className = 'producto-no-disponible';
    disponibilidad.textContent = DisponibilidadPublica.message;
    cuerpo.appendChild(disponibilidad);
  }

  card.append(imagen, cuerpo);
  const abrirDetalle = event => abrirModalProducto(gid, vars, 0, event.currentTarget);
  card.addEventListener('click', abrirDetalle);
  card.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    abrirDetalle(event);
  });
  return card;
}

function renderVistaEvento(idEvento) {
  const definicion = definicionVistaEvento(idEvento);
  const ids = gruposElegiblesVistaEvento(definicion);
  if (!VistaEventoB2C.canOpen(definicion, ids)) return false;

  const contenedor = document.getElementById('evento-productos');
  const titulo = document.getElementById('evento-titulo');
  const etiqueta = document.getElementById('evento-titulo-label');
  const descripcion = document.getElementById('evento-descripcion');
  if (!contenedor || !titulo || !etiqueta || !descripcion) return false;

  const textoTitulo = definicion.title || 'Selección especial';
  titulo.textContent = textoTitulo;
  etiqueta.textContent = textoTitulo;
  descripcion.textContent = definicion.description || '';
  descripcion.hidden = !definicion.description;
  contenedor.replaceChildren(...ids.map(gid => crearCardEvento(idEvento, gid, catalogo[gid])));
  return true;
}

function inicializarCTAsVistaEvento() {
  if (CANAL !== 'B2C') return;
  document.querySelectorAll('[data-vista-evento][data-evento-id]').forEach(cta => {
    const definicion = definicionVistaEvento(cta.dataset.eventoId);
    const puedeAbrir = VistaEventoB2C.canOpen(definicion, gruposElegiblesVistaEvento(definicion));
    cta.hidden = !puedeAbrir;
    cta.setAttribute('aria-hidden', String(!puedeAbrir));
    if (cta.dataset.eventoInicializado) return;
    cta.dataset.eventoInicializado = 'true';
    cta.addEventListener('click', event => abrirVistaEvento(cta.dataset.eventoId, event.currentTarget));
  });
}

function activarVistaEvento(idEvento, opciones = {}) {
  if (CANAL !== 'B2C' || !renderVistaEvento(idEvento)) return false;
  const evento = document.getElementById('vista-evento');
  if (!evento) return false;
  document.getElementById('vista-landing')?.classList.add('oculta');
  document.getElementById('vista-catalogo')?.classList.remove('visible');
  evento.classList.add('visible');
  evento.dataset.eventoId = idEvento;
  evento.setAttribute('aria-hidden', 'false');
  actualizarEstadoBarraMovil('landing');
  document.removeEventListener('keydown', escCerrarVistaEvento);
  document.addEventListener('keydown', escCerrarVistaEvento);
  window.scrollTo({ top: 0, behavior: opciones.instantaneo ? 'instant' : 'auto' });
  return true;
}

function desactivarVistaEvento() {
  const evento = document.getElementById('vista-evento');
  document.removeEventListener('keydown', escCerrarVistaEvento);
  if (!evento) return;
  evento.classList.remove('visible');
  evento.removeAttribute('data-evento-id');
  evento.setAttribute('aria-hidden', 'true');
}

function abrirVistaEvento(idEvento, disparador = document.activeElement, opciones = {}) {
  const yaVisible = document.getElementById('vista-evento')?.classList.contains('visible');
  if (!yaVisible && !opciones.desdeHistorial) actualizarHistorialUiActual();
  if (!activarVistaEvento(idEvento, opciones)) return false;
  if (!opciones.desdeHistorial) {
    if (!yaVisible) crearEntradaHistorialUi('evento', disparador);
    else actualizarHistorialUiActual();
  }
  return true;
}

function cerrarVistaEvento(opciones = {}) {
  const evento = document.getElementById('vista-evento');
  if (!evento?.classList.contains('visible')) return;
  if (!opciones.desdeHistorial && volverEnHistorialUi('evento')) return;
  desactivarVistaEvento();
  document.getElementById('vista-landing')?.classList.remove('oculta');
  actualizarEstadoBarraMovil('landing');
  window.scrollTo({ top: 0, behavior: opciones.instantaneo ? 'instant' : 'auto' });
}

function escCerrarVistaEvento(event) {
  if (event.key === 'Escape' && !document.getElementById('productoModal')) cerrarVistaEvento();
}

// Refresca la parte "de arriba" de una card (o del modal): label de
// variante, precio, precio con descuento, imagen y dots.
// Los elementos se pasan por parámetro para que sirva tanto para la card
// del catálogo como para el modal de producto.
function actualizarVistaCerrada(gid, vars, idx, imgEl, vlabelEl, vprecioEl, vprecioDtoEl, animar = true, dotsEl = null) {
  const v = vars[idx];
  const precio    = preciosDe(v).promo;
  const precioDto = preciosCantidadDe(v).promo;
  const uniDto    = parseInt(v['Uni Dto']) || 0;
  const hayDto    = uniDto > 0 && precioDto !== null;

  const aplicarCambios = (entrando) => {
    // Label
    if (vlabelEl) vlabelEl.textContent = buildVarianteLabel(v, vars);

    // Precio. La clase base se recuerda la primera vez, así el mismo código
    // sirve para .card-precio (catálogo) y .pm-precio (modal).
    if (vprecioEl) {
      if (!vprecioEl.dataset.claseBase) {
        vprecioEl.dataset.claseBase = vprecioEl.className || 'card-precio';
      }
      const base = vprecioEl.dataset.claseBase;
      if (precio !== null) {
        // En el modal el precio va acompañado de la etiqueta de promo; en la
        // card alcanza con el tachado.
        const enModal = vprecioEl.classList.contains('pm-precio') ||
                        base.indexOf('pm-precio') !== -1;
        vprecioEl.innerHTML = enModal ? htmlPrecioModal(v) : htmlPrecioCard(v);
        vprecioEl.className = base;
      } else {
        vprecioEl.textContent = 'Precio a confirmar';
        vprecioEl.className = base + ' sin-precio';
      }
    }

    // Precio con descuento por cantidad (debajo del precio normal). Ya viene
    // con la promo aplicada; no se muestra su valor anterior para no apilar
    // dos tachados en el mismo bloque.
    if (vprecioDtoEl) {
      if (hayDto) {
        vprecioDtoEl.innerHTML = `<strong>${formatPrecio(precioDto)} c/u</strong> ${uniDto} o más`;
        vprecioDtoEl.style.display = 'block';
      } else {
        vprecioDtoEl.style.display = 'none';
      }
    }

    const disponibilidadEl = document.getElementById(`vdisponible-${gid}`);
    if (disponibilidadEl) disponibilidadEl.hidden = !productoNoDisponible(v);

    // Imagen + placeholder + dots sincronizados
    if (imgEl) {
      const placeholder = imgEl.previousElementSibling;
      const url = v['Imagen'] && v['Imagen'].trim() ? v['Imagen'].trim() : null;

      const finalizar = () => {
        actualizarDots(gid, idx, dotsEl);
        if (entrando) entrando();
      };

      if (url) {
        imgEl.onload = () => {
          imgEl.style.display = 'block';
          if (placeholder) placeholder.style.display = 'none';
          finalizar();
        };
        imgEl.onerror = () => {
          imgEl.style.display = 'none';
          if (placeholder) placeholder.style.display = 'flex';
          finalizar();
        };
        // Si la imagen ya está cacheada, onload no se dispara — forzar
        if (imgEl.src === url && imgEl.complete) {
          imgEl.style.display = 'block';
          if (placeholder) placeholder.style.display = 'none';
          finalizar();
        } else {
          imgEl.src = url;
        }
      } else {
        imgEl.style.display = 'none';
        if (placeholder) placeholder.style.display = 'flex';
        finalizar();
      }
    }

    if (vlabelEl)  vlabelEl.style.opacity  = '1';
    if (vprecioEl) vprecioEl.style.opacity = '1';
    if (vprecioDtoEl) vprecioDtoEl.style.opacity = '1';

    // Badge NUEVO por variante: prendida/apagada según la variante actual.
    // Funciona tanto en el modal (.pm-img) como en las cards del catálogo
    // (.card-img-wrap), así al rotar la card la badge se va con la variante.
    if (imgEl) {
      const imgWrap = imgEl.closest('.pm-img, .card-img-wrap');
      if (imgWrap) {
        const badgeNuevoEl = imgWrap.querySelector(':scope > .badge-nuevo');
        const esNuevoAhora = esNuevo(v['Id']);
        if (esNuevoAhora) {
          imgWrap.classList.add('tiene-nuevo');
          if (!badgeNuevoEl) imgWrap.appendChild(badgeNuevo());
        } else {
          imgWrap.classList.remove('tiene-nuevo');
          if (badgeNuevoEl) badgeNuevoEl.remove();
        }
      }
    }
  };

  if (!animar || !imgEl) {
    aplicarCambios();
    return;
  }

  // Deslizamiento: sale hacia la izquierda, cambia contenido, entra desde la derecha
  imgEl.style.transition = 'opacity 280ms ease, transform 280ms ease';
  imgEl.style.opacity = '0';
  imgEl.style.transform = 'translateX(-14px)';
  if (vlabelEl)  vlabelEl.style.opacity  = '0';
  if (vprecioEl) vprecioEl.style.opacity = '0';
  if (vprecioDtoEl) vprecioDtoEl.style.opacity = '0';

  setTimeout(() => {
    aplicarCambios(() => {
      imgEl.style.transform = 'translateX(14px)';
      requestAnimationFrame(() => {
        imgEl.style.opacity = '1';
        imgEl.style.transform = 'translateX(0)';
      });
    });
  }, 280);
}

function actualizarDots(gid, idx, dotsEl) {
  dotsEl = dotsEl || document.getElementById(`dots-${gid}`);
  if (dotsEl) {
    dotsEl.querySelectorAll('.variante-dot').forEach((d, i) => {
      d.classList.toggle('active', i === idx);
    });
  }
}

function iniciarRotacion(gid, vars, imgEl, vlabelEl, vprecioEl, vprecioDtoEl) {
  const rot = rotaciones[gid];
  if (!rot) return;
  if (rot.timer) clearInterval(rot.timer);
  rot.timer = setInterval(() => {
    const card = document.getElementById(`card-${gid}`);
    // Mientras el producto esté abierto en el modal, la card no rota.
    if (!card || document.getElementById('productoModal')) return;
    rot.indexActual = (rot.indexActual + 1) % vars.length;
    actualizarVistaCerrada(gid, vars, rot.indexActual, imgEl, vlabelEl, vprecioEl, vprecioDtoEl);
  }, 3000);
}

// Sincroniza el índice de rotación de una card con la variante que haya
// quedado visible (elegida manualmente o no) y reanuda su rotación
// automática. Se usa siempre que una card se cierra, sea por su propio
// botón/click o porque se abrió otra card distinta.
function sincronizarYReanudarRotacion(gid) {
  const vars = catalogo[gid];
  if (!vars || !vars.length) return;
  const imgEl = document.querySelector(`#card-${gid} .card-img-wrap img`);
  const vlabelEl = document.getElementById(`vlabel-${gid}`);
  const vprecioEl = document.getElementById(`vprecio-${gid}`);
  const vprecioDtoEl = document.getElementById(`vprecio-dto-${gid}`);

  if (rotaciones[gid] && vlabelEl) {
    const idxActual = vars.findIndex(v => buildVarianteLabel(v, vars) === vlabelEl.textContent);
    rotaciones[gid].indexActual = idxActual >= 0 ? idxActual : 0;
  }
  if (imgEl) {
    imgEl.onload = null;
    imgEl.onerror = null;
  }
  if (vars.length > 1) iniciarRotacion(gid, vars, imgEl, vlabelEl, vprecioEl, vprecioDtoEl);
}

// ══════════════════════════════════════════════════════
//  MODAL DE PRODUCTO
//  Tocar una card abre el detalle en una ventana centrada con el fondo
//  desenfocado, en vez de expandir la card dentro del catálogo (que en
//  mobile desacomodaba el riel y dejaba al usuario perdido).
// ══════════════════════════════════════════════════════
function abrirModalProducto(gid, vars, indiceInicial = 0, disparador = document.activeElement, opciones = {}) {
  cerrarModalProducto(true);

  const indice = Math.max(0, Math.min(indiceInicial, vars.length - 1));
  const varianteInicial = vars[indice] || vars[0];

  const g = grupos[gid] || {};
  const nombre = g.nombre || vars[0]['Producto'] || 'Producto';
  const marca  = g.marca  || vars[0]['Marca']    || '';
  const cat    = g.categoria || vars[0]['Categoria'] || '';

  // En el modal la badge NUEVO se muestra solo para la variante actual.
  const nuevoInicial = esNuevo(varianteInicial['Id']);

  const overlay = document.createElement('div');
  overlay.className = 'pm-overlay';
  overlay.id = 'productoModal';
  overlay.dataset.gid = gid;
  overlay.dataset.varianteId = varianteInicial['Id'] || '';

  // Estructura en dos columnas: en desktop la foto va a la izquierda y toda
  // la información a la derecha (modal apaisado que entra sin scroll); en
  // mobile las columnas se apilan.
  // Los badges (promo/nuevo/carrito) se insertan por JS dentro de .pm-img,
  // todos en la esquina superior izquierda (para no chocar con la X).
  // NO se pone badge nuevo junto al precio — solo sobre la foto.
  overlay.innerHTML = `
    <div class="pm-panel" role="dialog" aria-modal="true" aria-label="${nombre}">
      <button class="pm-close" aria-label="Cerrar">
        <svg viewBox="0 0 20 20" fill="none"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
      </button>
      <div class="pm-media">
        <div class="pm-img${nuevoInicial ? ' tiene-nuevo' : ''}" id="pm-img-wrap">
          <div class="pm-img-placeholder"></div>
          <img alt="" style="display:none">
        </div>
        <button class="pm-nav pm-nav-prev" aria-label="Opción anterior">
          <svg viewBox="0 0 20 20" fill="none"><path d="M12 4l-6 6 6 6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="pm-nav pm-nav-next" aria-label="Opción siguiente">
          <svg viewBox="0 0 20 20" fill="none"><path d="M8 4l6 6-6 6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <div class="pm-dots"></div>
      </div>
      <div class="pm-col">
        <div class="pm-info">
          <div class="pm-marca"></div>
          <h3 class="pm-nombre"></h3>
          <div class="pm-variante"></div>
          <div class="pm-precio-wrap">
            <div class="pm-precio"></div>
            <div class="pm-precio-dto" style="display:none"></div>
          </div>
        </div>
        <div class="pm-detalle card-expanded pm-detalle-visible"></div>
      </div>
    </div>`;

  const panel   = overlay.querySelector('.pm-panel');
  const media   = overlay.querySelector('.pm-media');
  const imgWrap = overlay.querySelector('.pm-img');
  const imgEl   = overlay.querySelector('.pm-img img');
  const dotsEl  = overlay.querySelector('.pm-dots');
  const detalle = overlay.querySelector('.pm-detalle');

  overlay.querySelector('.pm-img-placeholder').textContent = getEmoji(cat);
  overlay.querySelector('.pm-marca').textContent  = marca;
  overlay.querySelector('.pm-nombre').textContent = nombre;

  // Badges sobre la foto del modal (ahora todos a la izquierda para no
  // superponerse con la X de cerrar).
  const etModal = etiquetaPromo(varianteInicial);
  const hayPromoModal = etModal && tienePromo(varianteInicial);
  if (hayPromoModal) imgWrap.classList.add('tiene-promo');
  if (hayPromoModal) imgWrap.appendChild(badgePromo(etModal));
  if (nuevoInicial) imgWrap.appendChild(badgeNuevo());

  // Badge carrito en ícono (círculo blanco con bolsita). Se marca visible
  // si este producto ya está en el carrito.
  const badgeCartModal = badgeCarritoIcono();
  badgeCartModal.id = `badge-modal-${gid}`;
  if (carrito.some(i => i.gid === gid)) badgeCartModal.classList.add('visible');
  imgWrap.appendChild(badgeCartModal);

  if (vars.length > 1) {
    vars.forEach((_, i) => {
      const d = document.createElement('div');
      d.className = 'variante-dot' + (i === 0 ? ' active' : '');
      dotsEl.appendChild(d);
    });
  } else {
    panel.classList.add('sin-variantes');
  }

  document.body.appendChild(overlay);
  bloquearScrollFondo(true);

  const api = renderDetalleProducto(gid, vars, {
    cont: detalle,
    imgEl,
    vlabelEl:     overlay.querySelector('.pm-variante'),
    vprecioEl:    overlay.querySelector('.pm-precio'),
    vprecioDtoEl: overlay.querySelector('.pm-precio-dto'),
    dotsEl
  }, indice);

  // Cambio de variante: flechas al costado de la foto (desktop y mobile) y
  // deslizando sobre la imagen (mobile).
  if (vars.length > 1 && api && api.irAVariante) {
    const cambiarVariante = dir => {
      api.irAVariante(dir);
      overlay.dataset.varianteId = api.varianteActual()?.['Id'] || '';
      actualizarHistorialUiActual();
    };
    overlay.querySelector('.pm-nav-prev').addEventListener('click', e => { e.stopPropagation(); cambiarVariante(-1); });
    overlay.querySelector('.pm-nav-next').addEventListener('click', e => { e.stopPropagation(); cambiarVariante(1); });
    attachSwipeModal(media, cambiarVariante);
  }

  // Cerrar: la X, tocar fuera del panel o Escape.
  overlay.querySelector('.pm-close').addEventListener('click', () => cerrarModalProducto());
  overlay.addEventListener('click', e => { if (e.target === overlay) cerrarModalProducto(); });
  panel.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('keydown', escCerrarModal);

  requestAnimationFrame(() => {
    overlay.classList.add('visible');
    enfocarCapaActiva('producto');
  });
  if (!opciones.desdeHistorial) crearEntradaHistorialUi('producto', disparador);
}

// Deslizar horizontalmente sobre la foto del modal para pasar de una
// variante a otra. No interfiere con el scroll vertical del panel.
function attachSwipeModal(zona, irAVariante) {
  let x0 = 0, y0 = 0, activo = false, decidido = false, horizontal = false;
  const UMBRAL = 34;

  zona.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return;
    x0 = e.touches[0].clientX;
    y0 = e.touches[0].clientY;
    activo = true; decidido = false; horizontal = false;
  }, { passive: true });

  zona.addEventListener('touchmove', e => {
    if (!activo) return;
    const dx = e.touches[0].clientX - x0;
    const dy = e.touches[0].clientY - y0;
    if (!decidido && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
      decidido = true;
      horizontal = Math.abs(dx) > Math.abs(dy);
    }
    if (horizontal) e.preventDefault();
  }, { passive: false });

  zona.addEventListener('touchend', e => {
    if (!activo) return;
    activo = false;
    if (!horizontal) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) < UMBRAL) return;
    irAVariante(dx < 0 ? 1 : -1);
  }, { passive: true });
}

// Bloquea el scroll de la página de fondo mientras hay un modal abierto,
// conservando la posición (en iOS no alcanza con overflow:hidden).
let scrollGuardado = 0;
let bloqueosDeScroll = 0;
function bloquearScrollFondo(activar) {
  if (activar) {
    if (bloqueosDeScroll++) return;
    scrollGuardado = window.scrollY || window.pageYOffset || 0;
    document.body.style.top = `-${scrollGuardado}px`;
    document.body.classList.add('modal-abierto');
  } else {
    if (!bloqueosDeScroll || --bloqueosDeScroll) return;
    document.body.classList.remove('modal-abierto');
    document.body.style.top = '';
    // Restaurar la posición. Se hace en el frame siguiente porque, al sacar
    // el position:fixed, el documento todavía no recuperó su altura y el
    // scrollTo quedaría recortado.
    // 'instant' evita que el scroll-behavior:smooth global anime la vuelta
    // (se vería como un salto raro al cerrar el modal).
    const y = scrollGuardado;
    window.scrollTo({ top: y, behavior: 'instant' });
    requestAnimationFrame(() => window.scrollTo({ top: y, behavior: 'instant' }));
  }
}

function escCerrarModal(e) {
  if (e.key === 'Escape') cerrarModalProducto();
}

function cerrarModalProducto(inmediato = false, desdeHistorial = false) {
  const overlay = document.getElementById('productoModal');
  if (!overlay) return;
  if (!inmediato && !desdeHistorial && volverEnHistorialUi('producto')) return;
  document.removeEventListener('keydown', escCerrarModal);
  if (!inmediato) bloquearScrollFondo(false);

  const gid = overlay.dataset.gid;
  const quitar = () => {
    overlay.remove();
    // La card del catálogo quedó con la variante que rotaba antes: se
    // reanuda su rotación normalmente.
    if (gid) sincronizarYReanudarRotacion(gid);
  };

  if (inmediato) { overlay.remove(); return; }
  overlay.classList.remove('visible');
  setTimeout(quitar, 200);
}

// ══ DETALLE DE PRODUCTO (contenido del modal) ══
// refs = { cont, imgEl, vlabelEl, vprecioEl, vprecioDtoEl, dotsEl }
function renderDetalleProducto(gid, vars, refs, indiceInicial = 0) {
  const expanded = refs.cont;
  const imgEl = refs.imgEl;
  expanded.innerHTML = '';

  const variantesUnicas = [...new Set(vars.map(v => v['Label_Variante']).filter(Boolean))];
  const tamañosUnicos   = [...new Set(vars.map(v => v['Label_Tamaño']).filter(Boolean))];
  const tiposVariante   = [...new Set(vars.map(v => v['Tipo_Variante']).filter(Boolean))];

  const esUnico         = vars.length === 1;
  const soloPorVariante = variantesUnicas.length > 0 && tamañosUnicos.length === 0;
  const soloPorTamaño   = tamañosUnicos.length > 0   && variantesUnicas.length === 0;
  const tieneDoble      = variantesUnicas.length > 0  && tamañosUnicos.length > 0;

  const varianteInicial = vars[Math.max(0, Math.min(indiceInicial, vars.length - 1))] || vars[0];
  let selVariante = varianteInicial?.['Label_Variante'] || null;
  let selTamaño   = varianteInicial?.['Label_Tamaño']   || null;
  let esPrimeraDibujada = true;

  function getVarianteSeleccionada() {
    if (esUnico) return vars[0];
    if (soloPorVariante) return vars.find(v => v['Label_Variante'] === selVariante) || null;
    if (soloPorTamaño)   return vars.find(v => v['Label_Tamaño']   === selTamaño)   || null;
    if (tieneDoble)      return vars.find(v => v['Label_Variante'] === selVariante && v['Label_Tamaño'] === selTamaño) || null;
    return vars[0];
  }

  function estaListo() {
    if (esUnico) return true;
    if (soloPorVariante) return !!selVariante;
    if (soloPorTamaño)   return !!selTamaño;
    if (tieneDoble)      return !!selVariante && !!selTamaño;
    return true;
  }

  function dibujar() {
    expanded.innerHTML = '';

    // Chips variante (sabor, color, etc.)
    if (!esUnico && variantesUnicas.length > 0) {
      const tit = document.createElement('div');
      tit.className = 'variantes-titulo';
      tit.textContent = tiposVariante[0] || 'Variante';
      expanded.appendChild(tit);

      const wrap = document.createElement('div');
      wrap.className = 'variantes-chips';
      variantesUnicas.forEach(val => {
        const chip = document.createElement('button');
        chip.className = 'chip' + (val === selVariante ? ' selected' : '');
        chip.textContent = val;
        chip.addEventListener('click', e => {
          e.stopPropagation();
          selVariante = val;
          if (tieneDoble) {
            // Mantener el tamaño actual si sigue disponible para esta variante;
            // si no, seleccionar automáticamente el primero disponible.
            const tamsDisponibles = [...new Set(
              vars.filter(v => v['Label_Variante'] === selVariante)
                  .map(v => v['Label_Tamaño'])
                  .filter(Boolean)
            )];
            if (!tamsDisponibles.includes(selTamaño)) {
              selTamaño = tamsDisponibles[0] || null;
            }
          }
          dibujar();
        });
        wrap.appendChild(chip);
      });
      expanded.appendChild(wrap);
    }

    // Chips tamaño
    if (!esUnico && tamañosUnicos.length > 0) {
      const tit = document.createElement('div');
      tit.className = 'variantes-titulo';
      tit.textContent = 'Tamaño';
      expanded.appendChild(tit);

      const wrap = document.createElement('div');
      wrap.className = 'variantes-chips';

      // Si doble selección, solo mostrar tamaños disponibles para la variante elegida
      const tamsDisponibles = tieneDoble && selVariante
        ? [...new Set(vars.filter(v => v['Label_Variante'] === selVariante).map(v => v['Label_Tamaño']).filter(Boolean))]
        : tamañosUnicos;

      tamañosUnicos.forEach(tam => {
        const disponible = tamsDisponibles.includes(tam);
        const chip = document.createElement('button');
        chip.className = 'chip' + (tam === selTamaño ? ' selected' : '') + (!disponible ? ' disabled' : '');
        chip.textContent = tam;
        chip.addEventListener('click', e => {
          e.stopPropagation();
          if (!disponible) return;
          selTamaño = tam;
          dibujar();
        });
        wrap.appendChild(chip);
      });
      expanded.appendChild(wrap);
    }

    // Precio
    const varSel = getVarianteSeleccionada();
    const precio    = varSel ? preciosDe(varSel).promo : null;
    const precioDto = varSel ? preciosCantidadDe(varSel).promo     : null;
    const uniDto    = varSel ? (parseInt(varSel['Uni Dto']) || 0)  : 0;

    // Sincronizar la parte de arriba de la card (label, precio e imagen) con
    // la variante elegida, usando la misma animación de deslizamiento que la
    // rotación automática (excepto en el primer render, que no debe animar).
    // Encabezado del modal (foto, variante y precio). Si todavía no se
    // eligió opción, se muestra la primera a modo de vista previa: si no,
    // el modal abriría sin foto ni precio y parecería roto.
    const idxSel = varSel ? vars.indexOf(varSel) : 0;
    actualizarVistaCerrada(gid, vars, idxSel >= 0 ? idxSel : 0, imgEl,
      refs.vlabelEl, refs.vprecioEl, refs.vprecioDtoEl, !esPrimeraDibujada, refs.dotsEl);
    esPrimeraDibujada = false;

    const pdiv = document.createElement('div');
    pdiv.className = 'precio-detalle';
    pdiv.innerHTML = precio !== null
      ? `<span class="precio-detalle-label">Precio unitario</span><span class="precio-detalle-valor">${htmlPrecioCard(precio)}</span>`
      : `<span class="precio-detalle-label">Precio</span><span class="precio-detalle-valor sin-precio">A confirmar</span>`;
    expanded.appendChild(pdiv);

    // Bloque descuento
    if (uniDto > 0 && precioDto !== null) {
      const dtoDiv = document.createElement('div');
      dtoDiv.className = 'descuento-bloque';
      dtoDiv.innerHTML = `<div class="descuento-info"><span class="dto-cantidad">Comprando ${uniDto} o más</span><strong>${formatPrecio(precioDto)} c/u</strong></div>`;
      expanded.appendChild(dtoDiv);
    }

    if (varSel && productoNoDisponible(varSel)) {
      const aviso = document.createElement('p');
      aviso.className = 'producto-no-disponible producto-no-disponible--detalle';
      aviso.textContent = DisponibilidadPublica.message;
      expanded.appendChild(aviso);
      return;
    }

    // (La imagen ya se actualiza junto con label y precio arriba, con animación)

    function resaltarOpciones() {
      const unselectedChips = expanded.querySelectorAll('.chip:not(.selected)');
      unselectedChips.forEach(chip => {
        chip.classList.remove('option-alert');
        void chip.offsetWidth;
        chip.classList.add('option-alert');
        setTimeout(() => chip.classList.remove('option-alert'), 1000);
      });

      const titulos = expanded.querySelectorAll('.variantes-titulo');
      titulos.forEach(t => {
        t.classList.remove('option-alert');
        void t.offsetWidth;
        t.classList.add('option-alert');
        setTimeout(() => t.classList.remove('option-alert'), 1000);
      });
    }

    // Cantidad + agregar
    const qtyRow = document.createElement('div');
    qtyRow.className = 'qty-row';

    let qty = 1;
    const qtyCtrl = document.createElement('div');
    qtyCtrl.className = 'qty-ctrl';

    const btnMenos = document.createElement('button');
    btnMenos.className = 'qty-btn';
    btnMenos.textContent = '−';

    const numWrap = document.createElement('div');
    numWrap.className = 'qty-num-wrap';
    numWrap.title = 'Tocá para escribir la cantidad';

    const numEl = document.createElement('input');
    numEl.type = 'number';
    numEl.min = '1';
    numEl.inputMode = 'numeric';
    numEl.pattern = '[0-9]*';
    numEl.className = 'qty-num';
    numEl.value = qty;

    const editIconWrap = document.createElement('span');
    editIconWrap.className = 'qty-edit-icon-wrap';
    editIconWrap.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="qty-edit-icon"><path stroke="none" d="M0 0h24v24H0z" fill="none"/><path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4"/><path d="M13.5 6.5l4 4"/></svg>`;

    numWrap.append(numEl, editIconWrap);

    const btnMas = document.createElement('button');
    btnMas.className = 'qty-btn';
    btnMas.textContent = '+';

    btnMenos.addEventListener('click', e => {
      e.stopPropagation();
      if (!estaListo()) {
        resaltarOpciones();
        return;
      }
      if (qty > 1) { qty--; numEl.value = qty; }
    });

    btnMas.addEventListener('click', e => {
      e.stopPropagation();
      if (!estaListo()) {
        resaltarOpciones();
        return;
      }
      qty++;
      numEl.value = qty;
    });

    numWrap.addEventListener('click', e => {
      e.stopPropagation();
      if (!estaListo()) {
        resaltarOpciones();
        return;
      }
      numEl.focus();
    });
    numEl.addEventListener('click', e => {
      e.stopPropagation();
      if (!estaListo()) {
        numEl.blur();
        resaltarOpciones();
      }
    });
    numEl.addEventListener('focus', e => {
      e.stopPropagation();
      if (!estaListo()) {
        numEl.blur();
        resaltarOpciones();
        return;
      }
      numEl.select();
    });
    numEl.addEventListener('input', e => {
      e.stopPropagation();
      const val = parseInt(numEl.value, 10);
      if (!isNaN(val) && val >= 1) {
        qty = val;
      }
    });
    numEl.addEventListener('blur', e => {
      e.stopPropagation();
      const val = parseInt(numEl.value, 10);
      if (isNaN(val) || val < 1) {
        qty = 1;
      } else {
        qty = val;
      }
      numEl.value = qty;
    });
    numEl.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        numEl.blur();
      }
    });

    qtyCtrl.append(btnMenos, numWrap, btnMas);

    const agregarBtn = document.createElement('button');
    agregarBtn.className = 'agregar-btn';

    if (!estaListo()) {
      agregarBtn.innerHTML = '<span class="agregar-btn-icon">+</span><span class="agregar-btn-text">Elegí una opción</span>';
      agregarBtn.classList.add('btn-disabled');
      numEl.readOnly = true;
      qtyCtrl.classList.add('disabled');
      qtyCtrl.addEventListener('click', e => {
        e.stopPropagation();
        resaltarOpciones();
      });
      agregarBtn.addEventListener('click', e => {
        e.stopPropagation();
        resaltarOpciones();
      });
    } else {
      agregarBtn.innerHTML = '<span class="agregar-btn-icon">+</span><span class="agregar-btn-text">Agregar al pedido</span>';
      agregarBtn.addEventListener('click', e => {
        e.stopPropagation();
        const v = getVarianteSeleccionada();
        if (!v) return;
        const valActual = parseInt(numEl.value, 10);
        const finalQty = (!isNaN(valActual) && valActual >= 1) ? valActual : qty;
        agregarAlCarrito(gid, v, finalQty);
        agregarBtn.innerHTML = '<span class="agregar-btn-icon">✓</span><span class="agregar-btn-text">Agregado</span>';
        setTimeout(() => {
          agregarBtn.innerHTML = '<span class="agregar-btn-icon">+</span><span class="agregar-btn-text">Agregar más</span>';
        }, 1500);
      });
    }

    qtyRow.append(qtyCtrl, agregarBtn);
    expanded.appendChild(qtyRow);

  }

  dibujar();

  // API para el modal: permite pasar a la variante siguiente/anterior desde
  // las flechas laterales o deslizando sobre la foto, manteniendo los chips
  // sincronizados con lo que se ve.
  return {
    varianteActual() {
      return getVarianteSeleccionada();
    },
    irAVariante(dir) {
      if (vars.length < 2) return;
      const actual = getVarianteSeleccionada() || vars[0];
      const idx = vars.indexOf(actual);
      const nueva = vars[((idx >= 0 ? idx : 0) + dir + vars.length) % vars.length];
      selVariante = nueva['Label_Variante'] || null;
      selTamaño   = nueva['Label_Tamaño']   || null;
      dibujar();
    }
  };
}

// ══ CARRITO ══
function precioEfectivo(item) {
  const aplica = item.uniDto > 0 && item.qty >= item.uniDto && item.precioDto !== null;
  return aplica ? item.precioDto : item.precio;
}

function porcentajeComoTexto(valor) {
  const numero = Number(String(valor || '').replace(',', '.').replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(numero) || numero <= 0) return '';
  return `${Number.isInteger(numero) ? numero : numero.toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`;
}

function porcentajeCalculado(precioAnterior, precioFinal) {
  if (!Number.isFinite(precioAnterior) || !Number.isFinite(precioFinal) || precioFinal >= precioAnterior) return '';
  return `${Math.round((precioAnterior - precioFinal) * 100 / precioAnterior)}%`;
}

// El único cálculo de envío para carrito, WhatsApp y traspaso por QR.
// shipping.js reúne la regla de envío y las utilidades del panel para evitar
// duplicar esta regla de negocio.
function resumenPedidoActual() {
  const items = carrito.map(item => ({
    unitPrice: precioEfectivo(item),
    quantity: item.qty,
    hasProductPromotion: item.tienePromoProducto
  }));
  const policy = window.MenosVueltasShipping;

  if (policy) {
    const base = policy.calculateShipping({ channel: CANAL, items });
    const promoApi = window.MenosVueltasPromotion;
    const hayPrecio = base.status !== 'confirm';
    const puedeAplicarCodigo = CANAL === 'B2C' && codigoPromocional && promoApi && hayPrecio;

    if (!puedeAplicarCodigo) {
      return {
        ...base,
        codeDiscount: 0,
        promotion: null,
        promotionLines: null,
        productsBeforeCode: base.productsTotal
      };
    }

    const promo = promoApi.calculatePromotion({
      percent: codigoPromocional.percent,
      items
    });
    const conCodigo = policy.calculateShipping({
      channel: 'B2C',
      validatedPromotion: codigoPromocional,
      items: [{ unitPrice: promo.discountedProductsTotal, quantity: 1 }]
    });
    return {
      ...conCodigo,
      codeDiscount: promo.discount,
      promotion: codigoPromocional,
      promotionLines: promo.lines,
      productsBeforeCode: promo.productsTotal,
      eligibleProductsTotal: promo.eligibleTotal
    };
  }

  // B2B puede cargar shared/app.js sin el helper B2C: conserva su total
  // histórico y no recibe una política de envío por defecto.
  const hasMissingPrice = items.some(item => item.unitPrice === null);
  const productsTotal = hasMissingPrice ? null : items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  return {
    productsTotal,
    shippingCost: 0,
    total: productsTotal,
    amountRemaining: 0,
    progress: 0,
    status: hasMissingPrice ? 'confirm' : 'not-applicable',
    codeDiscount: 0,
    promotion: null,
    promotionLines: null,
    productsBeforeCode: productsTotal
  };
}

// La medición es opcional: errores, bloqueadores o ausencia del módulo no
// pueden alterar el carrito ni consumir el gesto que abre WhatsApp.
function registrarEventoMetaB2C(accion, ...args) {
  if (CANAL !== 'B2C') return;
  try { window.MVMetaPixel?.[accion]?.(...args); } catch (_) {}
}

function agregarAlCarrito(gid, variante, qty, opciones = {}) {
  if (productoNoDisponible(variante) && !opciones.permitirNoDisponible) return false;
  const g      = grupos[gid] || {};
  const nombre = g.nombre    || variante['Producto'] || '';
  const marca  = g.marca     || variante['Marca']    || '';

  const partes = [];
  if (variante['Label_Variante']) partes.push(variante['Label_Variante']);
  if (variante['Label_Tamaño'])   partes.push(variante['Label_Tamaño']);
  else if (variante['Tamaño'] && variante['UM']) partes.push(`${variante['Tamaño']} ${variante['UM']}`);
  const varLabel = partes.join(' · ');

  // precioLista / precioDtoLista guardan el valor sin promo (para tacharlo);
  // precio y precioDto son ya los que paga el cliente. Así los subtotales, el
  // total y el mensaje de WhatsApp usan el precio real sin tener que acordarse
  // de aplicar el descuento en cada lugar.
  const pu = preciosDe(variante);
  const pc = preciosCantidadDe(variante);
  const precioLista    = pu.lista;
  const precioDtoLista = pc.lista;
  const precio    = pu.promo;
  const precioDto = pc.promo;
  const uniDto    = parseInt(variante['Uni Dto']) || 0;
  const tienePromoProducto = tienePromo(variante);
  const porcentajePromoProducto = porcentajeComoTexto(variante['promo']);
  const porcentajeCantidad = porcentajeComoTexto(variante['Dto']);
  const idProd    = variante['Id'];
  const imagen    = variante['Imagen']?.trim() || '';

  const existe = carrito.find(i => i.idProd === idProd);
  if (existe) {
    existe.qty += qty;
  } else {
    const detalleDescuentoB2C = CANAL === 'B2C'
      ? { porcentajePromoProducto, porcentajeCantidad }
      : {};
    carrito.push({ gid, idProd, nombre, marca, varLabel, precio, precioDto,
                   precioLista, precioDtoLista, uniDto, qty, imagen, tienePromoProducto,
                   ...detalleDescuentoB2C });
  }

  actualizarUICarrito();
  if (opciones.persistir !== false) guardarCarritoSesion();
  if (opciones.manual !== false) registrarPrimerAgregadoManual();

  // Mostrar ícono de carrito tanto en la card del catálogo como en el modal
  // si está abierto para este mismo producto.
  const badge = document.getElementById(`badge-${gid}`);
  if (badge) badge.classList.add('visible');
  const badgeModal = document.getElementById(`badge-modal-${gid}`);
  if (badgeModal) badgeModal.classList.add('visible');
  actualizarBadgesCarritoGrupo(gid);
  if (opciones.manual !== false) registrarEventoMetaB2C('addToCart', idProd, qty);
  return true;
}

function cambiarQtyCarrito(idx, delta) {
  if (itemNoDisponible(carrito[idx])) return;
  carrito[idx].qty = Math.max(1, carrito[idx].qty + delta);
  actualizarUICarrito();
  guardarCarritoSesion();
}

function cambiarQtyCarritoInput(idx, valStr, isFinal) {
  if (itemNoDisponible(carrito[idx])) return;
  let n = parseInt(valStr, 10);
  if (!isNaN(n) && n >= 1) {
    carrito[idx].qty = n;
    actualizarUICarrito(false);
    guardarCarritoSesion();

      const item = carrito[idx];
      const cont = document.getElementById('carritoItems');
    if (cont && cont.children[idx]) {
      const itemEl = cont.children[idx];
      const aplica = item.uniDto > 0 && item.qty >= item.uniDto && item.precioDto !== null;
      const resumen = resumenPedidoActual();

      let precioLinea = '';
      if (item.precio !== null) {
        precioLinea = htmlPrecioItemCarrito(item, aplica);
      } else {
        precioLinea = 'Precio a confirmar';
      }

      const precioEl = itemEl.querySelector('.ci-precio');
      if (precioEl) precioEl.innerHTML = precioLinea;

      const subtotalEl = itemEl.querySelector('.ci-subtotal');
      if (subtotalEl) subtotalEl.innerHTML = htmlSubtotalItemCarrito(item, idx, resumen);
    }
  }

  if (isFinal) {
    if (isNaN(n) || n < 1) {
      carrito[idx].qty = 1;
    }
    actualizarUICarrito(true);
    guardarCarritoSesion();
  }
}

function eliminarDelCarrito(idx) {
  const gid = carrito[idx].gid;
  carrito.splice(idx, 1);
  if (!carrito.some(i => i.gid === gid)) {
    const badge = document.getElementById(`badge-${gid}`);
    if (badge) badge.classList.remove('visible');
    const badgeModal = document.getElementById(`badge-modal-${gid}`);
    if (badgeModal) badgeModal.classList.remove('visible');
  }
  actualizarBadgesCarritoGrupo(gid);
  actualizarUICarrito();
  guardarCarritoSesion();
}

function referenciasCatalogoPorId() {
  const porId = {};
  Object.entries(catalogo).forEach(([gid, vars]) => {
    vars.forEach(v => { if (v['Id']) porId[String(v['Id'])] = { gid, v }; });
  });
  return porId;
}

function itemNoDisponible(item) {
  const actual = referenciasCatalogoPorId()[String(item.idProd)]?.v;
  return productoNoDisponible(actual);
}

function carritoTieneProductosNoDisponibles() {
  return DisponibilidadPublica.hasUnavailableItems(
    carrito.map(item => ({ unavailable: itemNoDisponible(item) }))
  );
}

function reconstruirCarritoDesdeReferencias(items) {
  carrito = [];
  const porId = referenciasCatalogoPorId();
  items.forEach(({ productId, quantity }) => {
    const ref = porId[String(productId)];
    if (ref) agregarAlCarrito(ref.gid, ref.v, quantity, {
      manual: false,
      persistir: false,
      permitirNoDisponible: true
    });
  });
  actualizarUICarrito();
  return carrito.length > 0;
}

function restaurarCarritoDesdeSesion() {
  const datos = leerCarritoSesion();
  if (!datos) return false;
  if (!reconstruirCarritoDesdeReferencias(datos.items)) {
    limpiarCarritoSesion();
    return false;
  }
  guardarCarritoSesion();
  if (datos.promoCode) aplicarCodigoPromocional(datos.promoCode);
  return true;
}

function actualizarUICarrito(rerenderItems = true) {
  const resumen    = resumenPedidoActual();
  const total      = resumen.productsBeforeCode ?? resumen.productsTotal ?? 0;
  const totalItems = carrito.reduce((s, i) => s + i.qty, 0);
  const hayPrecio  = resumen.status !== 'confirm';

  const countEl = document.getElementById('cartCount');
  if (countEl) {
    countEl.textContent = totalItems;
    countEl.classList.toggle('visible', totalItems > 0);
  }

  const floatCountEl = document.getElementById('cartFloatingCount');
  if (floatCountEl) {
    floatCountEl.textContent = totalItems;
    floatCountEl.classList.toggle('visible', totalItems > 0);
  }

  const mobileCountEl = document.getElementById('mobileCartCount');
  if (mobileCountEl) {
    mobileCountEl.textContent = totalItems;
    mobileCountEl.classList.toggle('visible', totalItems > 0);
  }

  // B2B conserva su total histórico. En B2C el mismo monto se muestra en el
  // encabezado del resumen plegable que se actualiza más abajo.
  const totalEl = document.getElementById('carritoTotal');
  if (totalEl) {
    if (hayPrecio) {
      totalEl.textContent = formatPrecio(resumen.total);
      totalEl.className = 'carrito-total-valor';
    } else {
      totalEl.textContent = 'Precios a confirmar';
      totalEl.className = 'carrito-total-valor sin-precios';
    }
  }

  const countEl2 = document.getElementById('carritoCount');
  if (countEl2) {
    countEl2.textContent = totalItems
      ? `${totalItems} ${totalItems === 1 ? 'producto' : 'productos'}`
      : '';
  }

  // Desglose en tres tramos, para que se vea de dónde sale cada rebaja:
  //   bruto     = precio de lista × cantidad, sin ningún descuento
  //   cantidad  = lo que baja por comprar de a varios (precio de lista)
  //   promo     = lo que baja el 10% sobre lo que quedaba después de lo anterior
  let bruto = 0, dtoCantidad = 0;
  carrito.forEach(i => {
    const aplica = i.uniDto > 0 && i.qty >= i.uniDto && i.precioDtoLista != null;
    bruto += (i.precioLista || 0) * i.qty;
    if (aplica) dtoCantidad += ((i.precioLista || 0) - i.precioDtoLista) * i.qty;
  });
  const dtoPromo = (bruto - dtoCantidad) - total;

  const mostrar = (id, visible) => {
    const el = document.getElementById(id);
    if (el) el.hidden = !visible;
  };
  const escribir = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };

  escribir('crSubtotal', hayPrecio ? formatPrecio(bruto) : '—');
  mostrar('crSubtotalFila', hayPrecio);

  const hayDescProd   = dtoPromo > 0;
  escribir('crPromoLabel', 'Descuentos');
  escribir('crPromo', '−' + formatPrecio(dtoPromo));
  mostrar('crPromoFila', hayPrecio && hayDescProd);

  escribir('crCantidad', '−' + formatPrecio(dtoCantidad));
  mostrar('crCantidadFila', hayPrecio && dtoCantidad > 0);

  const dtoCodigo = resumen.codeDiscount || 0;
  const codigo = resumen.promotion;
  escribir('crCodigoPromoLabel', codigo ? `Código ${codigo.code} (${codigo.percent}%)` : 'Código promocional');
  escribir('crCodigoPromo', '−' + formatPrecio(dtoCodigo));
  mostrar('crCodigoPromoFila', hayPrecio && dtoCodigo > 0);

  const mostrarEnvio = carrito.length > 0 && CANAL === 'B2C';
  escribir('crEnvio', resumen.status === 'confirm'
    ? 'A confirmar'
    : resumen.status === 'free' ? 'GRATIS' : formatPrecio(resumen.shippingCost));
  mostrar('crEnvioFila', mostrarEnvio);

  const mostrarProgreso = mostrarEnvio && resumen.status !== 'confirm';
  escribir('crEnvioProgresoTexto', resumen.status === 'free'
    ? '¡Tenés envío gratis!'
    : `Te faltan ${formatPrecio(resumen.amountRemaining)} para tener envío gratis`);
  const barra = document.getElementById('crEnvioProgresoBarra');
  if (barra) {
    barra.style.width = `${resumen.progress}%`;
    barra.setAttribute('aria-valuenow', String(resumen.progress));
  }
  escribirResumenCarritoTotal(hayPrecio ? formatPrecio(resumen.total) : 'Precios a confirmar');
  mostrar('crEnvioProgreso', mostrarProgreso);

  // Cierre del resumen: el ahorro total (promo + cantidad) en una línea
  // discreta bajo el total, sin recuadro — los dos descuentos ya están
  // detallados arriba, esto solo los suma.
  const ahorroTotal = dtoPromo + dtoCantidad + dtoCodigo;
  escribir('crAhorro', `Estás ahorrando ${formatPrecio(ahorroTotal)}`);
  mostrar('crAhorro', hayPrecio && ahorroTotal > 0);

  if (rerenderItems) {
    renderCarritoItems();
  }

  const hayNoDisponibles = carritoTieneProductosNoDisponibles();
  const nota = document.getElementById('carritoNota');
  if (nota) nota.textContent = hayNoDisponibles ? DisponibilidadPublica.message : '';
  document.querySelectorAll('.whatsapp-btn').forEach(btn => {
    btn.disabled = hayNoDisponibles;
    btn.setAttribute('aria-disabled', String(hayNoDisponibles));
  });

  actualizarEstadoCodigoPromocional();
}

function escribirResumenCarritoTotal(texto) {
  const total = document.getElementById('crResumenToggleTotal');
  if (total) total.textContent = texto;
}

function alternarResumenCarrito() {
  resumenCarritoAbierto = !resumenCarritoAbierto;
  const toggle = document.getElementById('carritoResumenToggle');
  const detalle = document.getElementById('carritoResumenDetalle');
  const accion = document.getElementById('crResumenToggleAccion');
  if (toggle) toggle.setAttribute('aria-expanded', String(resumenCarritoAbierto));
  if (detalle) {
    detalle.classList.toggle('abierto', resumenCarritoAbierto);
    detalle.setAttribute('aria-hidden', String(!resumenCarritoAbierto));
    detalle.inert = !resumenCarritoAbierto;
  }
  if (accion) accion.textContent = resumenCarritoAbierto ? 'Ocultar detalle' : 'Ver detalle';
}

// ══ SCROLL BOTÓN FLOTANTE CARRITO ══
window.addEventListener('scroll', () => {
  const floatBtn = document.getElementById('cartFloatingBtn');
  if (floatBtn) {
    if (window.scrollY > 100) {
      floatBtn.classList.add('visible');
    } else {
      floatBtn.classList.remove('visible');
    }
  }
}, { passive: true });

function renderCarritoItems() {
  const cont = document.getElementById('carritoItems');
  if (!carrito.length) {
    cont.innerHTML = '<div class="carrito-empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 01-8 0"/></svg><span>Tu carrito está vacío</span></div>';
    return;
  }
  cont.innerHTML = '';
  const resumen = resumenPedidoActual();

  carrito.forEach((item, idx) => {
    const noDisponible = itemNoDisponible(item);
    const aplica     = item.uniDto > 0 && item.qty >= item.uniDto && item.precioDto !== null;
    const subtotal   = htmlSubtotalItemCarrito(item, idx, resumen);

    let precioLinea = '';
    if (item.precio !== null) {
      precioLinea = htmlPrecioItemCarrito(item, aplica);
    } else {
      precioLinea = 'Precio a confirmar';
    }

    const div = document.createElement('div');
    div.className = 'carrito-item';
    const imgHtml = item.imagen
      ? `<img src="${item.imagen}" alt="" class="ci-img" onerror="this.remove(); this.parentElement.querySelector('.ci-img-placeholder')?.classList.remove('hidden')">`
      : '';
    div.innerHTML = `
      <div class="ci-thumb">
        ${imgHtml}
        <div class="ci-img-placeholder${item.imagen ? ' hidden' : ''}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 01-8 0"/></svg></div>
      </div>
      <div class="ci-info">
        <div class="ci-nombre">${item.marca} ${item.nombre}</div>
        ${item.varLabel ? `<div class="ci-variante">${item.varLabel}</div>` : ''}
        <div class="ci-precio">${precioLinea}</div>
        ${noDisponible ? `<p class="producto-no-disponible producto-no-disponible--carrito">${DisponibilidadPublica.message}</p>` : `<div class="ci-qty-row">
          <button class="ci-qty-btn" onclick="cambiarQtyCarrito(${idx}, -1)">−</button>
          <div class="ci-qty-wrap" title="Tocá para escribir la cantidad">
            <input type="number" min="1" inputmode="numeric" pattern="[0-9]*" class="ci-qty-num" value="${item.qty}"
              onfocus="this.select()"
              oninput="cambiarQtyCarritoInput(${idx}, this.value, false)"
              onchange="cambiarQtyCarritoInput(${idx}, this.value, true)"
              onblur="cambiarQtyCarritoInput(${idx}, this.value, true)"
              onkeydown="if(event.key==='Enter') this.blur()">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="ci-qty-edit-icon"><path stroke="none" d="M0 0h24v24H0z" fill="none"/><path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4"/><path d="M13.5 6.5l4 4"/></svg>
          </div>
          <button class="ci-qty-btn" onclick="cambiarQtyCarrito(${idx}, 1)">+</button>
        </div>`}
      </div>
      <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px">
        <button class="ci-eliminar" onclick="eliminarDelCarrito(${idx})" aria-label="Quitar"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M5 7l1 13a2 2 0 002 2h8a2 2 0 002-2l1-13M9 7V4a1 1 0 011-1h4a1 1 0 011 1v3"/></svg></button>
        <div class="ci-subtotal">${subtotal}</div>
      </div>
    `;
    cont.appendChild(div);
  });
}

function htmlSubtotalItemCarrito(item, idx, resumen) {
  const precio = precioEfectivo(item);
  if (precio === null) return 'S/P';

  const subtotal = precio * item.qty;
  const subtotalOriginal = (item.precioLista ?? precio) * item.qty;
  const lineaCodigo = resumen.promotionLines?.[idx];
  const subtotalFinal = lineaCodigo ? lineaCodigo.discountedTotal : subtotal;
  if (subtotalFinal >= subtotalOriginal) return formatPrecio(subtotalFinal);

  const porcentaje = CANAL === 'B2C' ? porcentajeDescuentoLinea(item, idx, resumen) : '';
  return `<s class="ci-subtotal-anterior">${formatPrecio(subtotalOriginal)}</s>` +
    `<strong class="ci-subtotal-con-descuento">${formatPrecio(subtotalFinal)}</strong>` +
    `<span class="ci-subtotal-etiqueta">${porcentaje || 'con descuento'}</span>`;
}

function porcentajeDescuentoLinea(item, idx, resumen) {
  const porcentajes = [];
  const aplicaCantidad = item.uniDto > 0 && item.qty >= item.uniDto && item.precioDto !== null;
  if (item.tienePromoProducto && item.precio < item.precioLista) {
    porcentajes.push(item.porcentajePromoProducto || porcentajeCalculado(item.precioLista, item.precio));
  }
  if (aplicaCantidad && item.precioDto < item.precio) {
    porcentajes.push(item.porcentajeCantidad || porcentajeCalculado(item.precio, item.precioDto));
  }
  const lineaCodigo = resumen.promotionLines?.[idx];
  if (lineaCodigo && lineaCodigo.discount > 0 && resumen.promotion) {
    porcentajes.push(`${resumen.promotion.percent}%`);
  }
  return [...new Set(porcentajes.filter(Boolean))].join(' + ');
}

function abrirCarrito(disparador = document.activeElement) {
  if (document.getElementById('carritoOverlay').classList.contains('open')) return;
  actualizarHistorialUiActual();
  document.getElementById('carritoOverlay').classList.add('open');
  bloquearScrollFondo(true);
  enfocarCapaActiva('carrito');
  crearEntradaHistorialUi('carrito', disparador);
}

function cerrarCarrito(desdeHistorial = false) {
  if (!document.getElementById('carritoOverlay').classList.contains('open')) return;
  if (!desdeHistorial && volverEnHistorialUi('carrito')) return;
  document.getElementById('carritoOverlay').classList.remove('open');
  bloquearScrollFondo(false);
}

// ══ CÓDIGO PROMOCIONAL B2C ══
function actualizarEstadoCodigoPromocional(mensaje, tipo) {
  const input = document.getElementById('codigoPromoInput');
  const aplicar = document.getElementById('codigoPromoAplicar');
  const quitar = document.getElementById('codigoPromoQuitar');
  const estado = document.getElementById('codigoPromoEstado');
  if (!input || !aplicar || !quitar || !estado) return;

  input.value = codigoPromocional ? codigoPromocional.code : input.value;
  input.disabled = Boolean(codigoPromocional);
  aplicar.hidden = Boolean(codigoPromocional);
  quitar.hidden = !codigoPromocional;
  if (mensaje !== undefined) {
    estado.textContent = mensaje;
    estado.className = `codigo-promo-estado${tipo ? ` ${tipo}` : ''}`;
  } else if (codigoPromocional) {
    estado.textContent = `${codigoPromocional.percent}% sobre productos elegibles.`;
    estado.className = 'codigo-promo-estado ok';
  }
}

function codigoNormalizado(value) {
  const api = window.MenosVueltasPromotion;
  return api ? api.normalizeCode(value) : String(value || '').trim().toUpperCase();
}

async function aplicarCodigoPromocional(valor) {
  if (CANAL !== 'B2C') return;
  const input = document.getElementById('codigoPromoInput');
  const aplicar = document.getElementById('codigoPromoAplicar');
  const code = codigoNormalizado(valor === undefined ? input?.value : valor);
  if (!code) {
    actualizarEstadoCodigoPromocional('Ingresá un código para aplicarlo.', 'error');
    return;
  }
  if (!carrito.length) {
    actualizarEstadoCodigoPromocional('Agregá productos antes de aplicar el código.', 'error');
    return;
  }

  if (aplicar) aplicar.disabled = true;
  actualizarEstadoCodigoPromocional('Validando código…');
  try {
    const url = `${SHEETS_URL_PUBLICA}?accion=validarCodigo&codigo=${encodeURIComponent(code)}&canal=b2c`;
    const respuesta = await fetch(url);
    const datos = await respuesta.json();
    if (!datos.ok || !datos.promocion) throw new Error(datos.error || 'Código inválido');

    codigoPromocional = {
      code: codigoNormalizado(datos.promocion.codigo),
      percent: Number(datos.promocion.porcentaje)
    };
    if (!Number.isFinite(codigoPromocional.percent) || codigoPromocional.percent <= 0) {
      throw new Error('Código inválido');
    }
    actualizarUICarrito();
    guardarCarritoSesion();
  } catch (error) {
    codigoPromocional = null;
    actualizarUICarrito();
    guardarCarritoSesion();
    actualizarEstadoCodigoPromocional('No pudimos validar el código. Revisalo o intentá nuevamente.', 'error');
  } finally {
    if (aplicar) aplicar.disabled = false;
  }
}

function quitarCodigoPromocional() {
  codigoPromocional = null;
  const input = document.getElementById('codigoPromoInput');
  if (input) input.value = '';
  actualizarUICarrito();
  guardarCarritoSesion();
  actualizarEstadoCodigoPromocional('Código quitado.');
}

// ══ WHATSAPP ══
// Arma el texto del pedido para WhatsApp. Separado del envío porque lo usan
// tanto el botón como el flujo del QR.
function construirMensajePedido() {
  const resumen   = resumenPedidoActual();
  const total     = resumen.productsBeforeCode ?? resumen.productsTotal ?? 0;
  const hayPrecio = resumen.status !== 'confirm';

  // Sin emojis ni caracteres decorativos fuera de Latin-1: WhatsApp Desktop
  // los recibe mal desde un enlace wa.me y los muestra como "?". Se usan
  // guiones y mayúsculas para marcar la jerarquía.
  let msg = '*PEDIDO*\n';
  msg += '--------------------------------\n\n';

  carrito.forEach((item, i) => {
    const aplica    = item.uniDto > 0 && item.qty >= item.uniDto && item.precioDto !== null;
    const pEfectivo = precioEfectivo(item);
    msg += `*${i + 1}. ${item.marca} ${item.nombre}*\n`;
    if (item.varLabel) msg += `   Variante: ${item.varLabel}\n`;
    msg += `   Cantidad: ${item.qty} unidades\n`;
    if (item.precio !== null) {
      msg += `   Precio unit.: ${formatPrecio(aplica ? item.precioDto : item.precio)}\n`;
      const subtotalOriginal = (item.precioLista ?? pEfectivo) * item.qty;
      const lineaCodigo = resumen.promotionLines?.[i];
      const subtotalFinal = lineaCodigo ? lineaCodigo.discountedTotal : pEfectivo * item.qty;
      if (subtotalFinal < subtotalOriginal) {
        const porcentaje = CANAL === 'B2C' ? porcentajeDescuentoLinea(item, i, resumen) : '';
        msg += `   Subtotal: ~${formatPrecio(subtotalOriginal)}~ → *${formatPrecio(subtotalFinal)}*${porcentaje ? ` (${porcentaje})` : ''}\n`;
      } else {
        msg += `   Subtotal: ${formatPrecio(subtotalFinal)}\n`;
      }
    } else {
      msg += `   Precio: a confirmar\n`;
    }
    msg += '\n';
  });

  msg += '--------------------------------\n';

  if (hayPrecio) {
    // Mismo desglose que el resumen del carrito: subtotal a precio de lista,
    // cada descuento en su propia línea y el ahorro total al final.
    let bruto = 0, dtoCantidad = 0;
    carrito.forEach(i => {
      const aplica = i.uniDto > 0 && i.qty >= i.uniDto && i.precioDtoLista != null;
      bruto += (i.precioLista || 0) * i.qty;
      if (aplica) dtoCantidad += ((i.precioLista || 0) - i.precioDtoLista) * i.qty;
    });
    const dtoPromo = (bruto - dtoCantidad) - total;
    const dtoCodigo = resumen.codeDiscount || 0;
    const ahorro   = dtoPromo + dtoCantidad + dtoCodigo;

    msg += `Subtotal: ${formatPrecio(bruto)}\n`;
    if (dtoPromo > 0) {
      msg += `Descuentos: -${formatPrecio(dtoPromo)}\n`;
    }
    if (dtoCantidad > 0) {
      msg += `Descuentos por cantidad: -${formatPrecio(dtoCantidad)}\n`;
    }
    if (resumen.promotion) {
      msg += `Código promocional: ${resumen.promotion.code} (${resumen.promotion.percent}%)\n`;
    }
    if (dtoCodigo > 0 && resumen.promotion) {
      msg += `Descuento por código: -${formatPrecio(dtoCodigo)}\n`;
    }
    if (CANAL === 'B2C') {
      msg += `Envío: ${resumen.status === 'free' ? 'GRATIS' : formatPrecio(resumen.shippingCost)}\n`;
    }
    msg += `\n*TOTAL: ${formatPrecio(resumen.total)}*\n`;
    if (ahorro > 0) msg += `Estás ahorrando ${formatPrecio(ahorro)}\n`;
  } else if (CANAL === 'B2C') {
    msg += 'Envío: a confirmar\n';
    msg += '\n*TOTAL: a confirmar*\n';
  }

  return msg;
}

function abrirWhatsAppConPedido() {
  if (!carrito.length || carritoTieneProductosNoDisponibles()) return;
  const url = `https://wa.me/${WHATSAPP_NUM}?text=${encodeURIComponent(construirMensajePedido())}`;
  registrarEventoMetaB2C('whatsAppOrderClick');
  window.open(url, '_blank');
}

// ══ TRASPASO DEL PEDIDO AL CELULAR (QR) ══
// El QR no lleva el mensaje entero — con 10 productos daba un código
// ilegible. Lleva solo "id X cantidad" separados por punto: la web del
// celular reconstruye nombres y precios desde el catálogo que ya tiene.
// Todo en MAYÚSCULA porque el QR tiene un modo alfanumérico mucho más
// compacto que solo admite 0-9 A-Z y unos pocos símbolos.
const PEDIDO_HASH_PREFIJO = 'P';

function codificarPedido() {
  if (carritoTieneProductosNoDisponibles()) return '';
  const items = carrito
    .filter(i => i.idProd)
    .map(i => `${i.idProd}X${i.qty}`)
    .join('.')
    .toUpperCase();
  const code = CANAL === 'B2C' && codigoPromocional ? encodeURIComponent(codigoPromocional.code) : '';
  return code ? `${items}:C${code}` : items;
}

function urlPedidoParaCelular() {
  if (carritoTieneProductosNoDisponibles()) return null;
  // El host va en MAYÚSCULA (los dominios no distinguen mayúsculas y así el
  // QR usa su modo alfanumérico, que ocupa casi la mitad). El path se deja
  // tal cual: ahí sí importan las mayúsculas y cambiarlo daría 404.
  // En producción el path es "/" y no cuesta nada; en local puede ser
  // "/b2c/index.html" y el QR sale apenas más grande, sin romperse.
  const host = location.origin.toUpperCase();
  return `${host}${location.pathname}#${PEDIDO_HASH_PREFIJO}${codificarPedido()}`;
}

// Reconstruye el carrito desde el hash al abrir la página en el celular.
// Se ejecuta una sola vez y limpia el hash, para que recargar no vuelva a
// agregar los mismos productos.
function restaurarPedidoDesdeHash() {
  const h = (location.hash || '').replace(/^#/, '');
  if (!h || h[0].toUpperCase() !== PEDIDO_HASH_PREFIJO) return false;

  const contenido = h.slice(1);
  const [itemsCodificados, codigoCodificado] = contenido.split(':C', 2);
  const partes = itemsCodificados.split('.').filter(Boolean);
  if (!partes.length) return false;
  const items = [];
  partes.forEach(par => {
    const [id, qty] = par.toUpperCase().split('X');
    const n = parseInt(qty, 10);
    if (id && !isNaN(n) && n > 0) items.push({ productId: id, quantity: n });
  });

  // Sacar el hash sin recargar ni dejar entrada en el historial.
  history.replaceState(history.state, '', location.pathname + location.search);

  // El QR reemplaza por completo el estado previo de este canal.
  codigoPromocional = null;
  limpiarCarritoSesion();
  const agregados = reconstruirCarritoDesdeReferencias(items);
  if (!agregados) {
    limpiarCarritoSesion();
    return false;
  }
  guardarCarritoSesion();

  if (CANAL === 'B2C' && codigoCodificado) {
    let codigo = '';
    try { codigo = decodeURIComponent(codigoCodificado); } catch (e) {}
    if (codigo) {
      const input = document.getElementById('codigoPromoInput');
      if (input) input.value = codigo;
      aplicarCodigoPromocional(codigo);
    }
  }

  mostrarCatalogo();
  abrirCarrito();
  const aviso = document.getElementById('carritoAvisoTraspaso');
  if (aviso) aviso.hidden = false;
  return true;
}

// ══ ENVIAR PEDIDO ══
// En celular va derecho a WhatsApp. En escritorio pregunta primero: abrir
// WhatsApp Web (que exige tener el teléfono vinculado, el paso donde más
// gente abandona) o pasar el pedido al celular con un QR.
function enviarWhatsApp() {
  if (!carrito.length || carritoTieneProductosNoDisponibles()) return;
  if (MQ_MOBILE.matches) { abrirWhatsAppConPedido(); return; }
  abrirModalEnvio();
}

function abrirModalEnvio(disparador = document.activeElement, opciones = {}) {
  if (carritoTieneProductosNoDisponibles()) return;
  cerrarModalEnvio();
  actualizarHistorialUiActual();

  const ov = document.createElement('div');
  ov.className = 'env-overlay';
  ov.id = 'envioModal';
  ov.innerHTML = `
    <div class="env-panel" role="dialog" aria-modal="true" aria-labelledby="envTitulo">
      <button class="env-close" aria-label="Cerrar">
        <svg viewBox="0 0 20 20" fill="none"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
      </button>

      <div class="env-paso" data-paso="elegir">
        <h3 id="envTitulo">¿Cómo querés enviarlo?</h3>
        <p class="env-sub">Tu pedido ya está armado. Elegí lo que te resulte más cómodo.</p>

        <button class="env-op" data-accion="web">
          <span class="env-ic env-ic--wa">
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 00-8.6 15.1L2 22l5-1.3A10 10 0 1012 2zm0 18.2a8.2 8.2 0 01-4.4-1.3l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1112 20.2zm4.6-5.4c-.3-.1-1.8-.9-2-1-.3-.1-.5-.2-.7.1-.2.3-.7 1-.9 1.2-.2.2-.3.2-.6.1-.3-.2-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.5-.5c.1-.2.2-.3.3-.5 0-.2 0-.4 0-.5 0-.2-.7-1.6-.9-2.2-.2-.6-.5-.5-.7-.5h-.6c-.2 0-.5.1-.8.4-.3.3-1 1-1 2.5s1.1 2.9 1.2 3.1c.2.2 2.1 3.3 5.2 4.6.7.3 1.3.5 1.7.6.7.2 1.4.2 1.9.1.6-.1 1.8-.7 2-1.4.3-.7.3-1.3.2-1.4z"/></svg>
          </span>
          <span class="env-tx">
            <b>Abrir WhatsApp en esta computadora</b>
          </span>
          <svg class="env-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>
        </button>

        <button class="env-op" data-accion="qr">
          <span class="env-ic">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM19 19h2v2h-2zM14 19h1M19 14h1"/></svg>
          </span>
          <span class="env-tx">
            <b>Continuar en tu celular</b>
            <span>Escaneás un código y seguís desde el teléfono</span>
          </span>
          <svg class="env-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>
        </button>
      </div>

      <div class="env-paso" data-paso="qr" hidden>
        <button class="env-volver">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
          Volver
        </button>
        <h3>Escaneá con tu celular</h3>
        <p class="env-sub">Escaneá el código con la cámara de tu celular. Se va a abrir tu pedido en tu celular, listo para enviar.</p>
        <div class="env-qr" id="envQr"></div>
      </div>
    </div>`;

  document.body.appendChild(ov);
  bloquearScrollFondo(true);

  const paso = n => {
    ov.querySelectorAll('.env-paso').forEach(p => { p.hidden = p.dataset.paso !== n; });
  };

  ov.querySelector('[data-accion="web"]').addEventListener('click', () => {
    abrirWhatsAppConPedido();
    cerrarModalEnvio();
  });

  ov.querySelector('[data-accion="qr"]').addEventListener('click', () => {
    paso('qr');
    dibujarQrPedido(ov.querySelector('#envQr'));
  });

  ov.querySelector('.env-volver').addEventListener('click', () => paso('elegir'));
  ov.querySelector('.env-close').addEventListener('click', () => cerrarModalEnvio());
  ov.addEventListener('click', e => { if (e.target === ov) cerrarModalEnvio(); });
  document.addEventListener('keydown', escCerrarEnvio);

  requestAnimationFrame(() => {
    ov.classList.add('visible');
    enfocarCapaActiva('envio');
  });
  if (!opciones.desdeHistorial) crearEntradaHistorialUi('envio', disparador);
}

function escCerrarEnvio(e) {
  if (e.key === 'Escape') cerrarModalEnvio();
}

function cerrarModalEnvio(silencioso = false, desdeHistorial = false) {
  const ov = document.getElementById('envioModal');
  if (!ov) return;
  if (!silencioso && !desdeHistorial && volverEnHistorialUi('envio')) return;
  document.removeEventListener('keydown', escCerrarEnvio);
  ov.remove();
  if (!silencioso) bloquearScrollFondo(false);
}

// El QR se dibuja con una librería que se carga solo cuando hace falta: no
// tiene sentido descargarla en cada visita si casi nadie llega hasta acá.
function dibujarQrPedido(cont) {
  if (!cont || cont.dataset.listo) return;
  const url = urlPedidoParaCelular();
  if (!url) return;

  const pintar = () => {
    cont.innerHTML = '';
    try {
      new QRCode(cont, {
        text: url,
        width: 208,
        height: 208,
        colorDark: '#2F3430',
        colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.M
      });
      cont.dataset.listo = '1';
    } catch (e) {
      cont.innerHTML = '<p class="env-error">No pudimos generar el código. Probá con la otra opción.</p>';
    }
  };

  if (window.QRCode) { pintar(); return; }

  cont.innerHTML = '<div class="env-qr-load"></div>';
  const sc = document.createElement('script');
  sc.src = 'https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js';
  sc.onload = pintar;
  sc.onerror = () => {
    cont.innerHTML = '<p class="env-error">No pudimos generar el código. Probá con la otra opción.</p>';
  };
  document.head.appendChild(sc);
}

// ══ HISTORIAL INTERNO DE INTERFAZ ══
// Solo guarda navegación efímera de esta página. No persiste el carrito ni
// modifica datos comerciales; al recargar se vuelve siempre al hero.
const MARCA_HISTORIAL_UI = 'menosVueltasUi';
let restaurandoHistorialUi = false;
let suspendiendoActualizacionHistorialUi = false;
let estadoHistorialUiActual = null;
let temporizadorHistorialScroll = null;

function capaUiActual() {
  const producto = document.getElementById('productoModal');
  if (producto) return { tipo: 'producto', productoId: producto.dataset.gid, varianteId: producto.dataset.varianteId || null };
  if (document.getElementById('envioModal')) return { tipo: 'envio' };
  if (document.getElementById('carritoOverlay')?.classList.contains('open')) return { tipo: 'carrito' };
  return null;
}

function selectorDeFocoUi(elemento, capa) {
  if (elemento?.id) return `#${CSS.escape(elemento.id)}`;
  if (capa === 'producto' && elemento?.closest?.('[id^="card-"], [id^="event-card-"]')) {
    return `#${CSS.escape(elemento.closest('[id^="card-"], [id^="event-card-"]').id)}`;
  }
  if (capa === 'carrito') {
    if (elemento?.classList?.contains('cart-floating-btn')) return '#cartFloatingBtn';
    if (elemento?.classList?.contains('mobile-bottom-nav-action--cart')) return '#mobileCartButton';
    return '.cart-trigger';
  }
  return null;
}

function estadoUiActual(capa = capaUiActual(), foco = null) {
  const catalogoVisible = document.getElementById('vista-catalogo')?.classList.contains('visible');
  const eventoVisible = document.getElementById('vista-evento')?.classList.contains('visible');
  const scrollActual = document.body.classList.contains('modal-abierto') ? scrollGuardado : window.scrollY;
  return {
    [MARCA_HISTORIAL_UI]: true,
    vista: eventoVisible ? 'evento' : (catalogoVisible ? 'catalogo' : 'landing'),
    catalogo: {
      categoria: filtroActivo,
      subcategoria: filtroSubcat,
      filtroEspecial,
      busqueda: busquedaActiva,
      scrollY: scrollActual
    },
    evento: eventoVisible ? {
      id: document.getElementById('vista-evento').dataset.eventoId || null,
      scrollY: scrollActual
    } : null,
    capa,
    foco
  };
}

function esEstadoUi(state) {
  return Boolean(state?.[MARCA_HISTORIAL_UI]);
}

function reemplazarEstadoHistorialUi() {
  if (restaurandoHistorialUi || suspendiendoActualizacionHistorialUi || !esEstadoUi(history.state)) return;
  const foco = history.state.foco || null;
  estadoHistorialUiActual = estadoUiActual(capaUiActual(), foco);
  history.replaceState(estadoHistorialUiActual, '', location.href);
}

function actualizarHistorialUiActual() {
  reemplazarEstadoHistorialUi();
}

function crearEntradaHistorialUi(tipo, disparador = document.activeElement) {
  if (restaurandoHistorialUi) return;
  estadoHistorialUiActual = estadoUiActual(capaUiActual(), selectorDeFocoUi(disparador, tipo));
  history.pushState(estadoHistorialUiActual, '', location.href);
}

function volverEnHistorialUi(tipo) {
  if (!esEstadoUi(history.state)) return false;
  if (tipo === 'evento' && history.state.vista !== 'evento') return false;
  if (tipo !== 'evento' && history.state.capa?.tipo !== tipo) return false;
  history.back();
  return true;
}

function enfocarCapaActiva(tipo) {
  const destino = tipo === 'producto'
    ? document.querySelector('#productoModal .pm-close')
    : tipo === 'envio'
      ? document.querySelector('#envioModal .env-close')
      : document.querySelector('#carritoOverlay .carrito-close');
  destino?.focus({ preventScroll: true });
}

function restaurarFocoUi(estadoSaliente) {
  const selector = estadoSaliente?.foco;
  if (!selector) return;
  requestAnimationFrame(() => document.querySelector(selector)?.focus({ preventScroll: true }));
}

function cerrarCapasParaHistorialUi() {
  document.removeEventListener('keydown', escCerrarModal);
  document.removeEventListener('keydown', escCerrarEnvio);
  desactivarVistaEvento();
  document.getElementById('productoModal')?.remove();
  document.getElementById('envioModal')?.remove();
  document.getElementById('carritoOverlay')?.classList.remove('open');
  bloqueosDeScroll = 0;
  document.body.classList.remove('modal-abierto');
  document.body.style.top = '';
}

function restaurarEstadoHistorialUi(estado, estadoSaliente) {
  if (!esEstadoUi(estado)) return;
  restaurandoHistorialUi = true;
  cerrarCapasParaHistorialUi();

  const esCatalogo = estado.vista === 'catalogo';
  const esEvento = estado.vista === 'evento';
  document.getElementById('vista-landing').classList.toggle('oculta', esCatalogo || esEvento);
  document.getElementById('vista-catalogo').classList.toggle('visible', esCatalogo);
  actualizarEstadoBarraMovil(esCatalogo ? 'catalogo' : 'landing');

  if (esCatalogo) {
    const contexto = estado.catalogo || {};
    filtroActivo = contexto.categoria || 'Todos';
    filtroSubcat = contexto.subcategoria || null;
    filtroEspecial = contexto.filtroEspecial || null;
    busquedaActiva = contexto.busqueda || '';
    const buscador = document.getElementById('buscador');
    if (buscador) buscador.value = busquedaActiva;
    catsAbiertas.clear();
    if (filtroActivo !== 'Todos') catsAbiertas.add(filtroActivo);
    actualizarEstadoFiltros();
    renderSubfiltros();
    renderGrupos();
    construirSidebar();
    const etiqueta = busquedaActiva || filtroEspecial
      ? (busquedaActiva ? `Resultados para "${busquedaActiva}"` : FILTROS_ESPECIALES[filtroEspecial]?.titulo)
      : (filtroSubcat || (filtroActivo !== 'Todos' ? filtroActivo : 'Catálogo completo'));
    document.getElementById('catalogo-titulo-label').textContent = etiqueta;
  }

  if (esEvento && !activarVistaEvento(estado.evento?.id, { desdeHistorial: true, instantaneo: true })) {
    document.getElementById('vista-landing').classList.remove('oculta');
  }

  const y = esEvento ? (estado.evento?.scrollY || 0) : (estado.catalogo?.scrollY || 0);
  window.scrollTo({ top: y, behavior: 'instant' });

  const capa = estado.capa;
  if (capa?.tipo === 'producto') {
    const vars = catalogo[capa.productoId];
    if (vars?.length) {
      const indice = Math.max(0, vars.findIndex(v => String(v['Id']) === String(capa.varianteId)));
      abrirModalProducto(capa.productoId, vars, indice, null, { desdeHistorial: true });
    }
  } else if (capa?.tipo === 'carrito') {
    abrirCarritoDesdeHistorialUi();
  } else if (capa?.tipo === 'envio') {
    abrirCarritoDesdeHistorialUi();
    abrirModalEnvio(null, { desdeHistorial: true });
  }

  restaurandoHistorialUi = false;
  estadoHistorialUiActual = esEvento && !document.getElementById('vista-evento')?.classList.contains('visible')
    ? estadoUiActual()
    : estado;
  restaurarFocoUi(estadoSaliente);
}

function abrirCarritoDesdeHistorialUi() {
  const overlay = document.getElementById('carritoOverlay');
  if (!overlay?.classList.contains('open')) {
    overlay?.classList.add('open');
    bloquearScrollFondo(true);
  }
}

function inicializarHistorialUi() {
  history.scrollRestoration = 'manual';
  estadoHistorialUiActual = estadoUiActual();
  history.replaceState(estadoHistorialUiActual, '', location.href);
  window.addEventListener('popstate', event => {
    const estadoSaliente = estadoHistorialUiActual;
    if (!esEstadoUi(event.state)) return;
    restaurarEstadoHistorialUi(event.state, estadoSaliente);
  });
  window.addEventListener('scroll', () => {
    clearTimeout(temporizadorHistorialScroll);
    temporizadorHistorialScroll = setTimeout(actualizarHistorialUiActual, 120);
  }, { passive: true });
}

// ══ NAVEGACIÓN ══
function actualizarEstadoBarraMovil(vista) {
  document.querySelectorAll('.mobile-bottom-nav-action[data-mobile-nav-vista]').forEach((boton) => {
    const estaActivo = boton.dataset.mobileNavVista === vista;
    boton.classList.toggle('is-active', estaActivo);
    if (estaActivo) boton.setAttribute('aria-current', 'page');
    else boton.removeAttribute('aria-current');
  });
}

function mostrarLanding(opciones = {}) {
  const estabaEnCatalogo = document.getElementById('vista-catalogo').classList.contains('visible');
  const estabaEnEvento = document.getElementById('vista-evento')?.classList.contains('visible');
  const estabaEnVistaEspecial = estabaEnCatalogo || estabaEnEvento;
  if (estabaEnVistaEspecial && !opciones.desdeHistorial) actualizarHistorialUiActual();
  document.getElementById('vista-landing').classList.remove('oculta');
  document.getElementById('vista-catalogo').classList.remove('visible');
  desactivarVistaEvento();
  actualizarEstadoBarraMovil('landing');
  window.scrollTo({ top: 0, behavior: opciones.instantaneo ? 'instant' : 'smooth' });
  if (estabaEnVistaEspecial && !opciones.desdeHistorial) crearEntradaHistorialUi(null);
}

function mostrarCatalogo(cat, sub, opciones = {}) {
  const estabaEnCatalogo = document.getElementById('vista-catalogo').classList.contains('visible');
  const estabaEnEvento = document.getElementById('vista-evento')?.classList.contains('visible');
  const creaEntrada = !estabaEnCatalogo && !opciones.desdeHistorial;
  if (creaEntrada) actualizarHistorialUiActual();
  // Al elegir una categoría, sus helpers actualizan filtros. Durante la
  // transición landing → catálogo todavía estamos parados sobre la entrada
  // de landing, por lo que esas actualizaciones no deben reemplazarla.
  if (creaEntrada) suspendiendoActualizacionHistorialUi = true;
  document.getElementById('vista-landing').classList.add('oculta');
  document.getElementById('vista-catalogo').classList.add('visible');
  if (estabaEnEvento) desactivarVistaEvento();
  actualizarEstadoBarraMovil('catalogo');
  window.scrollTo({ top: 0 });

  if (cat) {
    const btnCat = document.querySelector(`.filtro-btn[data-cat="${CSS.escape(cat)}"]`) || document.querySelector(`.filtro-btn[data-cat="${cat}"]`);
    setFiltroCategoria(cat, btnCat);
    if (sub) {
      filtroSubcat = sub;
      renderSubfiltros();
      renderGrupos();
    }
  }

  const label = sub || (cat && cat !== 'Todos' ? cat : 'Catálogo completo');
  document.getElementById('catalogo-titulo-label').textContent = label;
  if (cat) { catsAbiertas.clear(); if (cat !== 'Todos') catsAbiertas.add(cat); }
  construirSidebar();

  mostrarOnboardingToast();
  if (creaEntrada) suspendiendoActualizacionHistorialUi = false;
  if (creaEntrada) crearEntradaHistorialUi(null);
  else actualizarHistorialUiActual();
}

// Los CTAs principales de la landing siempre inician una exploración nueva,
// sin heredar filtros o una búsqueda de una visita anterior al catálogo.
function mostrarCatalogoCompleto() {
  mostrarCatalogo('Todos');
}

// Acciones de la barra inferior móvil: reutilizan la navegación existente
// para conservar filtros, foco e historial interno de SPEC A.
function abrirCatalogoDesdeBarra() {
  mostrarCatalogo('Todos');
}

function mostrarCatalogoEspecial(tipo, gid, varianteId) {
  const filtro = FILTROS_ESPECIALES[tipo];
  if (!filtro) return;

  mostrarCatalogo();

  setFiltroEspecial(tipo);
  document.getElementById('catalogo-titulo-label').textContent = filtro.titulo;
  mostrarOnboardingToast();

  if (!gid || !catalogo[gid]) return;
  const vars = catalogo[gid];
  const indiceNuevo = tipo === 'nuevos'
    ? vars.findIndex(v => esNuevo(v['Id']))
    : vars.findIndex(v => tienePromo(v) && (!varianteId || String(v.Id) === varianteId));

  // El catálogo y su filtro ya se renderizaron antes de crear el modal: así
  // la vuelta atrás deja al usuario en el contexto correcto.
  requestAnimationFrame(() => abrirModalProducto(gid, vars, indiceNuevo >= 0 ? indiceNuevo : 0));
}

// Franja de onboarding: avisa una sola vez por carga de página que las
// cards se pueden tocar para ver variantes y precio por cantidad. Solo
// se cierra con el botón "Entendido" — no sola ni al tocar un producto,
// para asegurarnos de que se lea. Si el usuario recarga o vuelve a entrar
// más tarde, se vuelve a mostrar (no se guarda en localStorage a propósito).
function mostrarOnboardingToast() {
  if (onbMostrado) return;
  if (document.getElementById('onbToast')) return;
  onbMostrado = true;

  const toast = document.createElement('div');
  toast.id = 'onbToast';
  toast.className = 'onb-toast';
  toast.innerHTML = `
    <span class="onb-toast-icon">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>
    </span>
    <span class="onb-toast-text">Tocá cualquier producto para ver sus variantes y precios por cantidad.</span>
    <button class="onb-toast-close">Entendido</button>
  `;
  document.body.appendChild(toast);

  toast.querySelector('.onb-toast-close').addEventListener('click', () => {
    document.getElementById('onbToast')?.remove();
  });
  // Esperamos a que termine la animacion de entrada del toast para medir su alto real
  scheduleAjusteCarrito(370);
}

function scrollLanding(id) {
  mostrarLanding();
  setTimeout(() => {
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: 'smooth' });
  }, 100);
}

// ══ MEGAMENU ══
function llenarMegamenu() {
  const grid = document.getElementById('megamenuGrid');
  grid.innerHTML = '';

  const estructura = {};
  Object.values(catalogo).forEach(vars => {
    const g   = grupos[vars[0]['Id_Grupo']] || {};
    const cat = g.categoria    || vars[0]['Categoria']    || 'Otros';
    const sub = g.subcategoria || vars[0]['Subcategoria'] || '';
    if (!estructura[cat]) estructura[cat] = new Set();
    if (sub) estructura[cat].add(sub);
  });

  Object.entries(estructura)
    .sort(([catA], [catB]) => compararEtiquetasCatalogo(catA, catB))
    .forEach(([cat, subs]) => {
    const col = document.createElement('div');
    col.className = 'megamenu-col';

    const catEl = document.createElement('button');
    catEl.className = 'megamenu-cat';
    catEl.textContent = cat;
    catEl.addEventListener('click', () => {
      cerrarMegamenu();
      mostrarCatalogo(cat);
    });
    col.appendChild(catEl);

    [...subs].sort(compararEtiquetasCatalogo).forEach(sub => {
      const btn = document.createElement('button');
      btn.className = 'megamenu-sub';
      btn.textContent = sub;
      btn.addEventListener('click', () => {
        cerrarMegamenu();
        mostrarCatalogo(cat, sub);
      });
      col.appendChild(btn);
    });

    grid.appendChild(col);
    });
}

function toggleMegamenu() {
  const dropdown = document.getElementById('navDropdown');
  const isOpen = dropdown.classList.contains('open');
  if (!isOpen) {
    // Posicionar justo debajo de la navbar
    const navbar = document.querySelector('.topbar');
    const navBottom = navbar.getBoundingClientRect().bottom;
    const menu = dropdown.querySelector('.nav-megamenu');
    menu.style.top = (navBottom + 6) + 'px';
  }
  dropdown.classList.toggle('open');
}
function cerrarMegamenu() {
  document.getElementById('navDropdown').classList.remove('open');
}

// ══ FAQ ══
function toggleFaq(btn) {
  const item = btn.parentElement;
  const isOpen = item.classList.contains('open');
  // Cerrar todos los demás
  document.querySelectorAll('.faq-item.open').forEach(el => el.classList.remove('open'));
  if (!isOpen) item.classList.add('open');
}

// ══ EVENTOS GLOBALES ══
document.addEventListener('click', e => {
  if (!e.target.closest('#navDropdown')) cerrarMegamenu();
});

document.getElementById('buscador').addEventListener('input', function() {
  busquedaActiva = this.value.trim();
  if (busquedaActiva) {
    filtroEspecial = null;
    filtroActivo = 'Todos';
    filtroSubcat = null;
    catsAbiertas.clear();
    actualizarEstadoFiltros();
    renderSubfiltros();
    mostrarCatalogo();
    document.getElementById('catalogo-titulo-label').textContent = `Resultados para "${busquedaActiva}"`;
  }
  renderGrupos();
});

// En pantallas chicas el placeholder completo no se alcanza a leer,
// así que se usa una versión corta.
(function ajustarPlaceholderBuscador() {
  const input = document.getElementById('buscador');
  const mq = window.matchMedia('(max-width: 600px)');
  const actualizar = () => {
    input.placeholder = mq.matches ? 'Buscar producto' : 'Buscar en el catálogo…';
  };
  actualizar();
  mq.addEventListener('change', actualizar);
})();

// ══ INIT ══
inicializarHistorialUi();
cargarDatos();

// ══════════════════════════════════════════════════════
//  DEMO "CÓMO HACER UN PEDIDO"
//  Un mockup (notebook en escritorio, teléfono en mobile) reproduce el paso
//  activo. Avanza solo cada 11 s y también se puede elegir a mano.
//  La secuencia arranca recién cuando la sección entra en pantalla, para que
//  nadie se pierda el principio, y se pausa al salir.
// ══════════════════════════════════════════════════════
// La duración la define el CSS (--demo-dur), que cambia según el
// dispositivo: en mobile la secuencia es más corta porque no hay puntero
// que se traslade entre un toque y otro.
function duracionPaso() {
  const zona = document.querySelector('.demo-pasos');
  if (!zona) return 9000;
  const v = getComputedStyle(zona).getPropertyValue('--demo-dur').trim();
  const n = parseFloat(v);
  if (!n) return 9000;
  return v.endsWith('ms') ? n : n * 1000;
}
let pasoActual = 1;
let pasoTimer = null;
let pasoEnPantalla = false;
let demoArrancada = false;

function irAPaso(n) {
  const items = document.querySelectorAll('.paso-item');
  if (!items.length) return;

  pasoActual = n;

  items.forEach(b => {
    const activo = Number(b.dataset.paso) === n;
    b.classList.toggle('activo', activo);
    b.setAttribute('aria-current', activo ? 'step' : 'false');
  });

  // Las dos maquetas (notebook y teléfono) se sincronizan a la vez: solo
  // una está visible según el ancho, pero así no hay que preguntar cuál.
  document.querySelectorAll('.mk-pant').forEach(p => {
    p.classList.toggle('activa', Number(p.dataset.paso) === n);
  });

  // Si el usuario elige un paso a mano antes de que la demo arranque sola,
  // se destraban las animaciones igual.
  if (!demoArrancada) arrancarDemo();
  reiniciarAnimaciones();
  programarPasoSiguiente();
}

// Fuerza a que todas las animaciones del paso activo empiecen desde cero.
// Sin esto, al cambiar de paso el nuevo mockup entra "a mitad de camino",
// porque las animaciones CSS comparten el reloj del documento.
function reiniciarAnimaciones() {
  const zona = document.querySelector('.demo-pasos');
  if (!zona) return;
  const objetivos = zona.querySelectorAll('.mk-pant.activa *, .paso-item.activo .paso-anillo-fill, .paso-item.activo .aro-fill');
  objetivos.forEach(el => {
    el.style.animation = 'none';
  });
  void zona.offsetWidth;                       // fuerza un reflow
  objetivos.forEach(el => { el.style.animation = ''; });
}

function arrancarDemo() {
  demoArrancada = true;
  document.querySelector('.demo-pasos')?.classList.add('demo-lista');
}

function programarPasoSiguiente() {
  clearTimeout(pasoTimer);
  if (!pasoEnPantalla) return;
  pasoTimer = setTimeout(() => irAPaso(pasoActual % 3 + 1), duracionPaso());
}

function initDemoPasos() {
  const seccion = document.getElementById('como-comprar');
  if (!seccion || !document.querySelector('.paso-item')) return;

  // Estado inicial sin animar: el paso 1 queda "congelado" en su primer
  // fotograma hasta que la sección se ve.
  document.querySelectorAll('.mk-pant').forEach(p => {
    p.classList.toggle('activa', Number(p.dataset.paso) === 1);
  });

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(entradas => {
      entradas.forEach(e => {
        pasoEnPantalla = e.isIntersecting;
        if (!pasoEnPantalla) { clearTimeout(pasoTimer); return; }
        // Primera vez que se ve: recién ahí empieza todo, desde el paso 1.
        if (!demoArrancada) {
          arrancarDemo();
          irAPaso(1);
        } else {
          programarPasoSiguiente();
        }
      });
    }, { threshold: 0.35 }).observe(seccion);
  } else {
    pasoEnPantalla = true;
    arrancarDemo();
    irAPaso(1);
  }
}

document.addEventListener('DOMContentLoaded', initDemoPasos);

// ══════════════════════════════════════════════════════
//  SECCIÓN NOSOTROS
//  Al entrar en pantalla se traza el subrayado del titular y las vueltas
//  aparecen de a una. Se dispara una sola vez.
// ══════════════════════════════════════════════════════
function initNosotros() {
  const seccion = document.querySelector('.vueltas');
  if (!seccion) return;

  if (!('IntersectionObserver' in window)) {
    seccion.classList.add('visible');
    return;
  }
  const obs = new IntersectionObserver(entradas => {
    entradas.forEach(e => {
      if (!e.isIntersecting) return;
      seccion.classList.add('visible');
      obs.disconnect();
    });
  }, { threshold: 0.25 });
  obs.observe(seccion);
}

document.addEventListener('DOMContentLoaded', initNosotros);

// ══ SCROLL REVEAL ══
function initReveal() {
  const observer = new IntersectionObserver((entries) => {
    entries.forEach(el => {
      if (el.isIntersecting) {
        el.target.classList.add('visible');
        observer.unobserve(el.target);
      }
    });
  }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });

  document.querySelectorAll('.reveal').forEach(el => observer.observe(el));
}

function addRevealClasses() {
  // Títulos de sección
  document.querySelectorAll('.seccion-h2-center, .sobre-title, .sobre-label').forEach(el => {
    el.classList.add('reveal');
  });

  // Pasos (lista de la demo animada)
  document.querySelectorAll('.paso-item').forEach((el, i) => {
    el.classList.add('reveal', `reveal-delay-${i + 1}`);
  });

  // FAQ items
  document.querySelectorAll('.faq-item').forEach((el, i) => {
    el.classList.add('reveal', `reveal-delay-${Math.min(i + 1, 3)}`);
  });

  // CTA final
  const cta = document.querySelector('.cta-final-inner');
  if (cta) cta.classList.add('reveal');

  initReveal();
}

// Iniciar reveal al cargar la página
document.addEventListener('DOMContentLoaded', addRevealClasses);


// ══ NUEVOS INGRESOS: flechas del riel (solo desktop) ══
// Se desactivan al llegar a cada extremo. El observer recalcula cuando las
// cards se cargan, que ocurre después de traer el catálogo.
document.addEventListener('DOMContentLoaded', () => {
  const track = document.getElementById('nuevos-grid');
  const prev  = document.getElementById('nuevosPrev');
  const next  = document.getElementById('nuevosNext');
  if (!track || !prev || !next) return;

  const paso = () => Math.round(track.clientWidth * 0.8);
  prev.addEventListener('click', () => track.scrollBy({ left: -paso(), behavior: 'smooth' }));
  next.addEventListener('click', () => track.scrollBy({ left:  paso(), behavior: 'smooth' }));

  const actualizarFlechas = () => {
    const maxScroll = track.scrollWidth - track.clientWidth;
    prev.disabled = track.scrollLeft <= 4;
    next.disabled = track.scrollLeft >= maxScroll - 4;
  };
  track.addEventListener('scroll', actualizarFlechas, { passive: true });
  new MutationObserver(actualizarFlechas).observe(track, { childList: true });
  window.addEventListener('resize', actualizarFlechas);
  actualizarFlechas();
});


/* ══════════════ CARTEL NOVEDADES ══════════════ */
const NOVEDADES_INSCRIPTO_KEY = 'mv_contacto_novedades';
const NOVEDADES_SESION_KEY = 'mv_novedades_intencion_v1_b2c';
const NOVEDADES_ESPERA_MS = 30 * 1000;
let cartelTimer = null;
let estadoNovedadesEnMemoria = null;
let arrastreCartelNovedades = null;

function resetearArrastreCartelNovedades() {
  const inner = document.querySelector('#cartelNovedades .cartel-novedades-inner');
  if (!inner) return;
  inner.style.transition = '';
  inner.style.transform = '';
}

function initArrastreCartelNovedades() {
  const handle = document.querySelector('#cartelNovedades .cartel-novedades-handle');
  const inner = document.querySelector('#cartelNovedades .cartel-novedades-inner');
  if (!handle || !inner || !window.PointerEvent) return;

  const terminarArrastre = (event, cancelado = false) => {
    const arrastre = arrastreCartelNovedades;
    if (!arrastre || event.pointerId !== arrastre.pointerId) return;
    arrastreCartelNovedades = null;
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);

    const distancia = Math.max(0, event.clientY - arrastre.inicioY);
    const duracion = Math.max(1, event.timeStamp - arrastre.inicioTiempo);
    const velocidad = distancia / duracion;
    const altura = inner.getBoundingClientRect().height;
    const debeCerrar = !cancelado && (
      distancia >= altura * 0.25 ||
      distancia >= 100 ||
      (distancia >= 32 && velocidad >= 0.7)
    );

    if (debeCerrar) {
      cerrarCartelNovedades();
      return;
    }

    inner.style.transition = 'transform 220ms cubic-bezier(.2,.8,.2,1)';
    inner.style.transform = '';
    inner.addEventListener('transitionend', resetearArrastreCartelNovedades, { once: true });
  };

  handle.addEventListener('pointerdown', event => {
    if (window.innerWidth > 768 || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    arrastreCartelNovedades = {
      pointerId: event.pointerId,
      inicioY: event.clientY,
      inicioTiempo: event.timeStamp
    };
    inner.style.transition = 'none';
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  handle.addEventListener('pointermove', event => {
    const arrastre = arrastreCartelNovedades;
    if (!arrastre || event.pointerId !== arrastre.pointerId) return;
    const distancia = Math.max(0, event.clientY - arrastre.inicioY);
    inner.style.transform = `translateY(${distancia}px)`;
    event.preventDefault();
  });

  handle.addEventListener('pointerup', event => terminarArrastre(event));
  handle.addEventListener('pointercancel', event => terminarArrastre(event, true));
}

function leerEstadoNovedades() {
  if (estadoNovedadesEnMemoria) return estadoNovedadesEnMemoria;
  try {
    const estado = JSON.parse(sessionStorage.getItem(NOVEDADES_SESION_KEY));
    if (estado && ['shown', 'closed'].includes(estado.state)) {
      estadoNovedadesEnMemoria = estado;
      return estado;
    }
    if (estado?.state === 'scheduled' && Number.isFinite(estado.firstAddedAt)) {
      estadoNovedadesEnMemoria = estado;
      return estado;
    }
  } catch (e) {}
  return null;
}

function guardarEstadoNovedades(estado) {
  estadoNovedadesEnMemoria = estado;
  try { sessionStorage.setItem(NOVEDADES_SESION_KEY, JSON.stringify(estado)); } catch (e) {}
}

function esperarCierreProductoParaNovedades() {
  const observer = new MutationObserver(() => {
    if (!document.getElementById('productoModal')) {
      observer.disconnect();
      intentarMostrarCartelNovedades();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

function intentarMostrarCartelNovedades() {
  const estado = leerEstadoNovedades();
  if (!estado || estado.state !== 'scheduled') return;
  if (document.getElementById('productoModal')) {
    esperarCierreProductoParaNovedades();
    return;
  }
  mostrarCartelNovedades();
}

function programarCartelNovedades() {
  const estado = leerEstadoNovedades();
  if (!estado || estado.state !== 'scheduled') return;
  clearTimeout(cartelTimer);
  const restante = Math.max(0, estado.firstAddedAt + NOVEDADES_ESPERA_MS - Date.now());
  cartelTimer = setTimeout(intentarMostrarCartelNovedades, restante);
}

function registrarPrimerAgregadoManual() {
  if (!document.getElementById('cartelNovedades') || leerEstadoNovedades()) return;
  guardarEstadoNovedades({ state: 'scheduled', firstAddedAt: Date.now() });
  programarCartelNovedades();
}

function initCartelNovedades() {
  if (!document.getElementById('cartelNovedades')) return;
  initArrastreCartelNovedades();
  // Si ya se inscripto, nunca mas le mostramos el cartel
  let yaInscripto = false;
  try { yaInscripto = localStorage.getItem(NOVEDADES_INSCRIPTO_KEY) === '1'; } catch(e) {}
  if (yaInscripto) return;
  programarCartelNovedades();
}

function mostrarCartelNovedades() {
  const cartel = document.getElementById('cartelNovedades');
  if (!cartel) return;
  const estado = leerEstadoNovedades();
  if (!estado || estado.state !== 'scheduled') return;
  guardarEstadoNovedades({ ...estado, state: 'shown' });
  clearTimeout(cartelTimer);
  cartelTimer = null;
  resetearArrastreCartelNovedades();
  cartel.hidden = false;
  // Ocultamos el onboarding toast para que no se superponga
  const onb = document.querySelector('.onb-toast');
  if (onb) onb.hidden = true;
  document.body.style.paddingBottom = '';
  document.getElementById('cartelNovedadesInicial').hidden = false;
  document.getElementById('cartelNovedadesFormulario').hidden = true;
  document.getElementById('cartelNovedadesExito').hidden = true;
  // Limpiamos campos y errores
  const inputNombre = document.getElementById('novedadesNombre');
  const inputNumero = document.getElementById('novedadesNumero');
  inputNombre.value = '';
  inputNumero.value = '';
  // Limpiar errores cuando el usuario empiece a escribir
  [inputNombre, inputNumero].forEach(inp => {
    inp.addEventListener('input', function() {
      this.parentElement.classList.remove('cartel-error-campo');
      const err = document.getElementById('cartelNovedadesError');
      if (err && document.querySelectorAll('.cartel-error-campo').length === 0) {
        err.hidden = true;
      }
    });
  });
  limpiarErroresCartel();
}

function cerrarCartelNovedades() {
  const cartel = document.getElementById('cartelNovedades');
  if (!cartel) return;
  arrastreCartelNovedades = null;
  resetearArrastreCartelNovedades();
  cartel.hidden = true;
  document.body.style.paddingBottom = '';
  // Volvemos a mostrar el onboarding si lo habiamos ocultado
  const onb = document.querySelector('.onb-toast');
  if (onb && sessionStorage.getItem('onbCerrado') !== '1') onb.hidden = false;
  const estado = leerEstadoNovedades();
  if (estado) guardarEstadoNovedades({ ...estado, state: 'closed' });
  if (cartelTimer) clearTimeout(cartelTimer);
  cartelTimer = null;
}

function abrirFormularioNovedades() {
  document.getElementById('cartelNovedadesInicial').hidden = true;
  document.getElementById('cartelNovedadesFormulario').hidden = false;
  limpiarErroresCartel();
  document.getElementById('novedadesNombre').focus();
  scheduleAjusteCarrito(50);
}

function volverInicioCartel() {
  document.getElementById('cartelNovedadesInicial').hidden = false;
  document.getElementById('cartelNovedadesFormulario').hidden = true;
  document.getElementById('cartelNovedadesExito').hidden = true;
  limpiarErroresCartel();
  scheduleAjusteCarrito(50);
}

function limpiarErroresCartel() {
  const err = document.getElementById('cartelNovedadesError');
  if (err) {
    err.hidden = true;
    err.textContent = '';
    err.classList.remove('shake');
  }
  document.querySelectorAll('.cartel-campo').forEach(c => c.classList.remove('cartel-error-campo'));
  const btn = document.getElementById('btnEnviarNovedades');
  if (btn) {
    btn.disabled = false;
    const txt = btn.querySelector('.btn-texto');
    if (txt) txt.textContent = 'Enviar';
    const spin = btn.querySelector('.btn-spinner');
    if (spin) spin.hidden = true;
  }
}

async function enviarContactoNovedades() {
  const inputNombre = document.getElementById('novedadesNombre');
  const inputNumero = document.getElementById('novedadesNumero');
  const errEl = document.getElementById('cartelNovedadesError');
  const nombre = (inputNombre.value || '').trim();
  let numero = (inputNumero.value || '').replace(/\D/g, '');
  limpiarErroresCartel();

  // Validacion personalizada por campo
  let errores = [];
  let camposError = [];

  if (!nombre || nombre.length < 2) {
    errores.push('Ingresá tu nombre.');
    camposError.push(inputNombre);
  }

  if (numero.startsWith('0')) numero = numero.slice(1);
  if (numero.length < 8) {
    errores.push('Ingresá un número de WhatsApp válido (al menos 8 dígitos).');
    camposError.push(inputNumero);
  }

  if (errores.length > 0) {
    // Mostramos el/los errores
    errEl.textContent = errores.join(' ');
    errEl.hidden = false;
    // Resaltamos solo los campos que fallan
    camposError.forEach(input => input.parentElement.classList.add('cartel-error-campo'));
    // Scrolleamos hasta el error y reproducimos la animacion
    errEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    // Forzamos la reproduccion de la animacion de shake
    errEl.style.animation = 'none';
    errEl.offsetHeight; // trigger reflow
    errEl.style.animation = '';
    return;
  }

  if (!numero.startsWith('54')) numero = '549' + numero;

  const btn = document.getElementById('btnEnviarNovedades');
  btn.disabled = true;
  btn.querySelector('.btn-texto').textContent = 'Guardando...';
  btn.querySelector('.btn-spinner').hidden = false;

  try {
    // Guardamos el contacto directamente en la hoja de Google Sheets
    await fetch(SHEETS_URL_PUBLICA, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        accion: 'guardarContacto',
        contacto: {
          numero,
          nombre,
          fecha: new Date().toISOString(),
          origen: 'cartel-novedades-b2c'
        }
      })
    });
    // Si se guardo bien, nunca mas le mostramos el cartel
    try { localStorage.setItem(NOVEDADES_INSCRIPTO_KEY, '1'); } catch(e) {}
    // Mostramos pantalla de exito
    document.getElementById('cartelNovedadesFormulario').hidden = true;
    document.getElementById('cartelNovedadesExito').hidden = false;
    toast('Perfecto! Te agregamos a la lista');
    scheduleAjusteCarrito(50);
  } catch(e) {
    errEl.textContent = 'No se pudo guardar tu información, intenta nuevamente.';
    errEl.hidden = false;
    errEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    btn.disabled = false;
    btn.querySelector('.btn-texto').textContent = 'Enviar';
    btn.querySelector('.btn-spinner').hidden = true;
  }
}

// Inicializamos el cartel cuando cargue la pagina
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initCartelNovedades);
} else {
  initCartelNovedades();
}

/* ══════════════════════════════════════════════════════
   POSICION DINAMICA CARRITO FLOTANTE (SOLO MOBILE)
   El boton sube/baja automaticamente solo cuando hay un
   cartel o un toast ocupando la esquina inferior derecha,
   no corre en escritorio y no mide durante animaciones
   para evitar saltos o que se vaya fuera de pantalla.
══════════════════════════════════════════════════════ */
let BASE_BOTTOM_CARRITO = 20;

function refrescarBaseBottomCarrito() {
  const btn = document.querySelector('.cart-floating-btn');
  if (!btn) return;
  // Desactivamos transiciones temporalmente para leer el valor base real del CSS
  // sin que animen cambios intermedios que rompan los calculos
  const transicionAnterior = btn.style.transition;
  btn.style.transition = 'none';
  // Quitamos cualquier estilo inline para leer el valor del media query que corresponda
  btn.style.bottom = '';
  // Forzamos reflow para que el valor sea el final, no intermedio
  void btn.offsetHeight;
  BASE_BOTTOM_CARRITO = parseFloat(getComputedStyle(btn).bottom) || 20;
  // Restauramos la transicion
  btn.style.transition = transicionAnterior;
}

function ajustarPosicionCarritoFlotante() {
  const btn = document.querySelector('.cart-floating-btn');
  if (!btn) return;

  // Solo aplicamos esto en mobile (<=768px), en escritorio el cartel esta abajo a la izquierda
  // y no se superpone con el boton del carrito que esta abajo a la derecha
  if (window.innerWidth > 768) {
    btn.style.bottom = '';
    return;
  }

  const margenSeguridad = 16;
  let offsetTotal = 0;

  // Chequeamos que elementos estan visibles en este momento exacto:
  // - Cuando se abre el cartel, el JS ya oculta el toast, asi que nunca sumamos los dos.
  // - Solo tomamos el elemento MAS ALTO que esta abajo, para no sumar de mas.
  const toastVisible = document.querySelector('.onb-toast:not([hidden])');
  const cartelVisible = document.getElementById('cartelNovedades') && !document.getElementById('cartelNovedades').hidden;

  if (cartelVisible) {
    const cartel = document.getElementById('cartelNovedades');
    offsetTotal = cartel.offsetHeight + margenSeguridad;
  } else if (toastVisible) {
    offsetTotal = toastVisible.offsetHeight + margenSeguridad;
  }

  // Aplicamos la posicion final directamente, sin resettear el valor antes (evita
  // que se dispare una animacion de vuelta a la base que rompia los calculos)
  btn.style.bottom = (BASE_BOTTOM_CARRITO + offsetTotal) + 'px';
}

// Programamos el ajuste para que corra siempre DESPUES de que terminen todos
// los cambios de DOM y animaciones, no en el medio
function scheduleAjusteCarrito(espera = 0) {
  clearTimeout(window._carritoAjusteTimer);
  window._carritoAjusteTimer = setTimeout(ajustarPosicionCarritoFlotante, espera);
}

function initPosicionCarritoDinamica() {
  // Leemos el valor base inicial antes de cualquier cambio
  refrescarBaseBottomCarrito();
  scheduleAjusteCarrito(100);

  // Escuchamos cambios de estado (hidden/agregado/borrado) y reajustamos cuando terminen
  const obs = new MutationObserver((mutations) => {
    let cambio = false;
    for (const m of mutations) {
      if (m.type === 'attributes' && m.attributeName === 'hidden') { cambio = true; break; }
      if (m.type === 'childList' && (m.addedNodes.length || m.removedNodes.length)) { cambio = true; break; }
    }
    if (!cambio) return;

    const cartelAhoraVisible = document.getElementById('cartelNovedades') && !document.getElementById('cartelNovedades').hidden;
    if (cartelAhoraVisible) {
      // Cuando se abre el cartel esperamos a que termine TODA la animacion de slide up (400ms)
      // antes de medir, sino agarramos valores intermedios y sube de a poco
      scheduleAjusteCarrito(430);
    } else {
      // Cuando se cierra algo, o se cambia de estado dentro del cartel, esperamos 1 frame
      scheduleAjusteCarrito(16);
    }
  });

  obs.observe(document.body, {
    attributes: true,
    subtree: true,
    childList: true,
    attributeFilter: ['hidden']
  });

  // Reajustar al cambiar tamanio/orientacion: recalculamos tambien el valor base por si cambia el media query
  window.addEventListener('resize', () => {
    clearTimeout(window._resizeCarritoTimer);
    window._resizeCarritoTimer = setTimeout(() => {
      refrescarBaseBottomCarrito();
      ajustarPosicionCarritoFlotante();
    }, 120);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initPosicionCarritoDinamica);
} else {
  initPosicionCarritoDinamica();
}

// Funcion de toast simple para notificaciones
function toast(mensaje) {
  const existente = document.querySelector('.mv-toast-notif');
  if (existente) existente.remove();
  const t = document.createElement('div');
  t.className = 'mv-toast-notif';
  t.textContent = mensaje;
  document.body.appendChild(t);
  setTimeout(() => t.classList.add('visible'), 10);
  setTimeout(() => {
    t.classList.remove('visible');
    setTimeout(() => t.remove(), 300);
  }, 2500);
}
