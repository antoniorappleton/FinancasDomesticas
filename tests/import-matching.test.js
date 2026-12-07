import test from 'node:test';
import assert from 'node:assert/strict';
import {
  merchantTokens, descriptionSimilarity, buildLearnedIndex, findLearnedCategory,
  matchCategoryByName, categoryPath, scoreDuplicate, findDuplicateMatches, dateWindow,
} from '../public/src/lib/import-matching.js';

const NOW = Date.parse('2026-12-01T00:00:00Z');

test('merchant tokens ignore bank prefixes and reference codes', () => {
  assert.deepEqual(merchantTokens('COMPRA 0375 PINGO DOCE LISBOA'), ['pingo', 'doce']);
  assert.deepEqual(merchantTokens('Pagamento cartão *8003 Netflix.com'), ['netflix']);
});

test('description similarity tolerates truncated merchant names', () => {
  assert.equal(descriptionSimilarity('Continen Amadora', 'Continente amadora'), 1);
  assert.equal(descriptionSimilarity('Pingo doce', 'Galp'), 0);
});

test('learning: single distinctive word, recent correction wins, sign respected', () => {
  const idx = buildLearnedIndex([
    { description: 'Netflix.com', category_id: 'subs', typeCode: 'EXPENSE', date: '2026-10-01' },
    { description: 'Uber trip', category_id: 'restaurantes', typeCode: 'EXPENSE', date: '2025-06-01' },
    { description: 'Uber trip', category_id: 'restaurantes', typeCode: 'EXPENSE', date: '2025-07-01' },
    { description: 'Uber trip', category_id: 'transportes', typeCode: 'EXPENSE', date: '2026-11-20' },
  ], NOW);

  assert.equal(findLearnedCategory(idx, 'COMPRA Netflix com Amsterdam', -12.99)?.category_id, 'subs');
  assert.equal(findLearnedCategory(idx, 'UBER TRIP HELP.UBER.COM', -8)?.category_id, 'transportes');
  // Reembolso (entrada) não herda uma regra de despesa
  assert.equal(findLearnedCategory(idx, 'Netflix.com', 12.99), null);
});

test('short single-word signatures are not learned', () => {
  const idx = buildLearnedIndex([{ description: 'Bar', category_id: 'x', typeCode: 'EXPENSE', date: '2026-11-01' }], NOW);
  assert.equal(findLearnedCategory(idx, 'Bar', -2), null);
});

const CATS = [
  { id: 'alim', name: 'Alimentação', parent_id: null, kind: 'expense' },
  { id: 'cont', name: 'Continente', parent_id: 'alim', kind: 'expense' },
  { id: 'rest', name: 'Restaurantes', parent_id: 'alim', kind: 'expense' },
  { id: 'trans', name: 'Transportes', parent_id: null, kind: 'expense' },
  { id: 'vv', name: 'Via Verde/Estacionamentos/Portagens', parent_id: 'trans', kind: 'expense' },
  { id: 'sal', name: 'Ordenado', parent_id: null, kind: 'income' },
];

test('category names: child beats parent, split names and plurals', () => {
  assert.equal(matchCategoryByName(CATS, 'Continente Bom Dia Amadora', ['expense'])?.id, 'cont');
  assert.equal(matchCategoryByName(CATS, 'Via verde portugal', ['expense'])?.id, 'vv');
  assert.equal(matchCategoryByName(CATS, 'Portagem A5', ['expense'])?.id, 'vv');
  const parent = matchCategoryByName(CATS, 'Despesas transportes escolares', ['expense']);
  assert.equal(parent?.id, 'trans');
  assert.equal(parent?.isLeaf, false);
  // kind errado (ordenado é receita) não corresponde num valor negativo
  assert.equal(matchCategoryByName(CATS, 'Ordenado', ['expense']), null);
});

test('category path shows parent › child', () => {
  const byId = new Map(CATS.map((c) => [c.id, c]));
  assert.equal(categoryPath(byId, 'cont'), 'Alimentação › Continente');
  assert.equal(categoryPath(byId, 'alim'), 'Alimentação');
});

test('duplicates: certain, likely and not duplicate', () => {
  const ex = { id: 1, date: '2026-11-03', amount: 23.4, description: 'Pingo doce', typeCode: 'EXPENSE' };
  assert.equal(scoreDuplicate({ date: '2026-11-03', amount: -23.4, description: 'COMPRA 0375 PINGO DOCE' }, ex)?.level, 'certain');
  assert.equal(scoreDuplicate({ date: '2026-11-05', amount: -23.4, description: 'Pingo Doce Benfica' }, ex)?.level, 'likely');
  assert.equal(scoreDuplicate({ date: '2026-11-03', amount: -23.4, description: 'Jantar' }, ex)?.level, 'likely');
  assert.equal(scoreDuplicate({ date: '2026-11-05', amount: -23.4, description: 'Galp' }, ex), null);
  assert.equal(scoreDuplicate({ date: '2026-11-03', amount: -23.41, description: 'Pingo doce' }, ex), null);
  assert.equal(scoreDuplicate({ date: '2026-11-03', amount: 23.4, description: 'Pingo doce' }, ex), null); // entrada ≠ despesa
});

test('duplicate matching is one-to-one', () => {
  const items = [
    { date: '2026-11-03', amount: -1.2, description: 'Cafe central' },
    { date: '2026-11-03', amount: -1.2, description: 'Cafe central' },
  ];
  const existing = [{ id: 'a', date: '2026-11-03', amount: 1.2, description: 'Cafe central', typeCode: 'EXPENSE' }];
  const m = findDuplicateMatches(items, existing);
  assert.equal(m.size, 1);
});

test('date window adds margin', () => {
  assert.deepEqual(dateWindow([{ date: '2026-11-03' }, { date: '2026-11-20' }], 3), { from: '2026-10-31', to: '2026-11-23' });
  assert.equal(dateWindow([]), null);
});
