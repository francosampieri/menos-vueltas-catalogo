const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'shared', 'app.js'), 'utf8');
const renderBlock = source.match(/function renderNuevosIngresos\(\) \{[\s\S]*?\n\}/)?.[0];
const landingOrder = source.match(/const ORDEN_NUEVOS_LANDING_B2C = \[[\s\S]*?\];/)?.[0];
const discountOrder = source.match(/const DESCUENTOS_LANDING_B2C = \[[\s\S]*?\];/)?.[0];

function render(channel, products) {
  assert.ok(landingOrder, 'the landing must have a B2C display order separate from the full Nuevos list');
  assert.ok(renderBlock);
  const list = source.match(new RegExp(`const NUEVOS_${channel} = \\[[\\s\\S]*?\\];`))?.[0];
  const cards = [];
  const section = { style: {} };
  const context = {
    CANAL: channel,
    catalogo: products.reduce((groups,[id,gid,promo]) => { (groups[gid] ||= []).push({Id:id, promo}); return groups; }, {}),
    tienePromo:v=>!!v.promo,
    document: {getElementById:id=>id==='nuevos-grid'?{innerHTML:'',appendChild:card=>cards.push(card)}:section},
    crearCardNuevo:gid=>({gid}),
    crearCardVerTodosNuevos:()=>({all:true})
  };
  vm.runInNewContext(`${list}\nconst NUEVOS=NUEVOS_${channel};\n${landingOrder}\n${discountOrder}\nfunction esNuevo(id){return NUEVOS.includes(String(id));}\nfunction grupoTieneNuevo(vars){return vars.some(v=>esNuevo(v.Id));}\n${renderBlock}\nrenderNuevosIngresos();`,context);
  return cards;
}

const products = [['563','298'],['564','299'],['582','311'],['583','312'],['584','313'],['585','314'],['587','316'],['588','317']];

test('shows the configured discounted products in the requested order', () => {
  const cards = render('B2C', [['192','62',true],['546','287',true],['587','316',true],['429','201',true],['177','118',true],['999','other',true]]);
  assert.deepEqual(cards.filter(card=>!card.all).map(card=>card.gid), ['118','201','316','287','62']);
  assert.equal(cards.at(-1).all,true);
});

test('omits coffee when only another size is discounted', () => {
  assert.deepEqual(render('B2C', [['177','118',false],['178','118',true]]), []);
});

test('hides the B2C strip when no products are discounted', () => {
  assert.deepEqual(render('B2C', [['563','298',false]]), []);
});

test('preserves the existing B2B order independently of the B2C landing selection', () => {
  const cards = render('B2B',[['484','b'],['541','c'],['532','a']]);
  assert.deepEqual(cards.filter(card=>!card.all).map(card=>card.gid),['a','b','c']);
});


test('omits missing or no-longer-discounted selections without replacements', () => {
  const cards = render('B2C', [['177','118',false],['587','316',true],['999','other',true]]);
  assert.deepEqual(cards.filter(card => !card.all).map(card => card.gid), ['316']);
});

test('B2C heading and both landing actions target discounts', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'b2c', 'index.html'), 'utf8');
  assert.match(html, /Descuentos de la semana<\/h2>/);
  assert.match(html, /onclick="mostrarCatalogoEspecial\('descuento'\)">Ver todos/);
  const card = source.match(/function crearCardNuevo\(gid, vars(?:, variantePreferida)?\) \{[\s\S]*?\n\}/)[0];
  const cta = source.match(/function crearCardVerTodosNuevos\(\) \{[\s\S]*?\n\}/)[0];
  assert.match(card, /mostrarCatalogoEspecial\(CANAL === 'B2C' \? 'descuento' : 'nuevos', gid/);
  assert.match(cta, /mostrarCatalogoEspecial\(CANAL === 'B2C' \? 'descuento' : 'nuevos'\)/);
});


test('discount card chooses the discounted variant and opens its group through the discount filter', () => {
  const block = source.match(/function crearCardNuevo\(gid, vars(?:, variantePreferida)?\) \{[\s\S]*?\n\}/)[0];
  const nodes = [];
  const createElement = () => {
    const node = { children: [], classList: {add() {}}, appendChild(child) { this.children.push(child); }, append(...children) { this.children.push(...children); }, addEventListener(event, fn) { this[event] = fn; } };
    nodes.push(node);
    return node;
  };
  let navigation, displayed;
  const context = {CANAL:'B2C', grupos:{}, document:{createElement}, tienePromo:v=>v.discount,
    esNuevo:()=>false, preciosDe:v=>({promo:v.price}), preciosCantidadDe:()=>({promo:null}),
    mostrarCatalogoEspecial:(...args)=>navigation=args, getEmoji:()=>'', buildVarianteLabel:v=>v.Id,
    htmlPrecioCard:v=>(displayed=v.Id), productoNoDisponible:()=>false, etiquetaPromo:()=>'', badgeNuevo:()=>({})};
  vm.runInNewContext(`${block}; card = crearCardNuevo('group', [{Id:'regular',price:100}, {Id:'sale',price:80,discount:true}]);`, context);
  assert.equal(displayed, 'sale');
  context.card.click();
  assert.deepEqual(navigation, ['descuento', 'group', 'sale']);
});

test('trailing card opens the appropriate filter for each channel', () => {
  const block = source.match(/function crearCardVerTodosNuevos\(\) \{[\s\S]*?\n\}/)[0];
  for (const [channel, expected] of [['B2C','descuento'],['B2B','nuevos']]) {
    let selected;
    const card = {setAttribute(){}, addEventListener(event, fn){this[event]=fn;}};
    const context = {CANAL:channel, document:{createElement:()=>card}, mostrarCatalogoEspecial:filter=>selected=filter};
    vm.runInNewContext(`${block}; crearCardVerTodosNuevos().click();`, context);
    assert.equal(selected, expected);
  }
});


test('shows and opens the explicitly selected discounted variant', () => {
  const block = source.match(/function crearCardNuevo\(gid, vars(?:, variantePreferida)?\) \{[\s\S]*?\n\}/)[0];
  const createElement = () => ({ classList:{add(){}}, appendChild(){}, append(){}, addEventListener(event, fn){this[event]=fn;} });
  let displayed, navigation;
  const context = {CANAL:'B2C', grupos:{}, document:{createElement}, tienePromo:v=>v.discount,
    esNuevo:()=>false, preciosDe:v=>({promo:v.price}), preciosCantidadDe:()=>({promo:null}),
    mostrarCatalogoEspecial:(...args)=>navigation=args, getEmoji:()=>'', buildVarianteLabel:v=>v.Id,
    htmlPrecioCard:v=>(displayed=v.Id), productoNoDisponible:()=>false, etiquetaPromo:()=>'', badgeNuevo:()=>({})};
  vm.runInNewContext(`${block}; card = crearCardNuevo('group', [{Id:'first',price:80,discount:true}, {Id:'chosen',price:70,discount:true}], 'chosen');`, context);
  assert.equal(displayed, 'chosen');
  context.card.click();
  assert.deepEqual(navigation, ['descuento', 'group', 'chosen']);
});

test('special catalog opens the requested discounted variant', () => {
  const block = source.match(/function mostrarCatalogoEspecial\(tipo, gid(?:, varianteId)?\) \{[\s\S]*?\n\}/)[0];
  let opened;
  const context = {FILTROS_ESPECIALES:{descuento:{titulo:'Descuentos'}}, catalogo:{g:[{Id:'first',discount:true},{Id:'chosen',discount:true}]},
    mostrarCatalogo(){}, setFiltroEspecial(){}, document:{getElementById:()=>({})}, mostrarOnboardingToast(){},
    tienePromo:v=>v.discount, esNuevo:()=>false, requestAnimationFrame:fn=>fn(), abrirModalProducto:(...args)=>opened=args};
  vm.runInNewContext(`${block}; mostrarCatalogoEspecial('descuento', 'g', 'chosen');`,context);
  assert.equal(opened[2],1);
});


test('special catalog defaults to first discounted variant when no selection is provided', () => {
  const block = source.match(/function mostrarCatalogoEspecial\(tipo, gid(?:, varianteId)?\) \{[\s\S]*?\n\}/)[0];
  let opened;
  const context = {FILTROS_ESPECIALES:{descuento:{titulo:'Descuentos'}}, catalogo:{g:[{Id:'regular'}, {Id:'sale',discount:true}]},
    mostrarCatalogo(){}, setFiltroEspecial(){}, document:{getElementById:()=>({})}, mostrarOnboardingToast(){},
    tienePromo:v=>v.discount, esNuevo:()=>false, requestAnimationFrame:fn=>fn(), abrirModalProducto:(...args)=>opened=args};
  vm.runInNewContext(`${block}; mostrarCatalogoEspecial('descuento', 'g');`,context);
  assert.equal(opened[2],1);
});
