// src/lib/import-matching.js
//
// Lógica pura (sem DOM nem Supabase) usada na importação de extratos:
//   1) Aprendizagem de categorias a partir do histórico do utilizador
//   2) Reconhecimento de categorias pai/filho pelos nomes que o utilizador
//      deu às suas próprias categorias
//   3) Deteção de movimentos do extrato que já existem na base de dados
//
// Mantida à parte de settings.js para poder ser testada com `node --test`.

export function normText(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Palavras que identificam o *tipo* de movimento (variam de banco para banco)
// e não o comerciante — ignoradas ao construir a "assinatura" do comerciante.
export const MERCHANT_STOPWORDS = new Set([
  "compra", "compras", "pagamento", "pagamentos", "pag", "trf", "imed", "transf",
  "transferencia", "dd", "debito", "direto", "credito", "cartao", "mb", "way",
  "pos", "multibanco", "visa", "mastercard", "p", "de", "da", "do", "das",
  "dos", "e", "em", "na", "no", "a", "o", "lda", "sa", "unip", "contactless",
  "pt", "prt", "estrang", "com", "bill", "www", "http", "https", "ref", "lisboa",
  "porto", "eur", "pay", "deb",
]);

// Palavras significativas de uma descrição, sem posição fixa e sem códigos
// numéricos — robusto a prefixos diferentes consoante o banco.
export function merchantTokens(description) {
  return [
    ...new Set(
      normText(description)
        .split(" ")
        .filter(
          (t) =>
            t &&
            t.length > 1 &&
            !/^\d+$/.test(t) &&
            !/^[a-z]?\d{3,}[a-z]?$/.test(t) && // códigos tipo "x12345"
            !MERCHANT_STOPWORDS.has(t),
        ),
    ),
  ];
}

// Semelhança entre duas descrições (0..1): fração de palavras partilhadas em
// relação ao conjunto mais pequeno. Também aceita prefixos (≥4 letras), porque
// os bancos cortam nomes longos ("CONTINEN" vs "CONTINENTE").
export function descriptionSimilarity(a, b) {
  const ta = merchantTokens(a);
  const tb = merchantTokens(b);
  if (!ta.length || !tb.length) {
    return normText(a) && normText(a) === normText(b) ? 1 : 0;
  }
  const tokenMatches = (x, y) =>
    x === y || (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x)));
  let shared = 0;
  for (const x of ta) if (tb.some((y) => tokenMatches(x, y))) shared++;
  return shared / Math.min(ta.length, tb.length);
}

// Direção do dinheiro de um tipo de transação: +1 entra, -1 sai.
export function typeDirection(typeCode) {
  if (typeCode === "INCOME") return 1;
  if (typeCode === "EXPENSE" || typeCode === "SAVINGS") return -1;
  return 0;
}

// =================== 1) APRENDIZAGEM ===================

const DAY = 86400000;

// rows: [{ description, category_id, typeCode, expense_nature, date }]
// Agrupa por assinatura do comerciante e faz "votação" com peso maior para os
// registos recentes (meia-vida de ~3 meses) — uma correção recente ganha a
// classificações antigas, mas um engano isolado não apaga um padrão forte.
export function buildLearnedIndex(rows, now = Date.now()) {
  const bySig = new Map();
  for (const r of rows || []) {
    if (!r?.category_id) continue;
    const tokens = merchantTokens(r.description);
    if (!tokens.length) continue;
    // Assinaturas de 1 só palavra só se a palavra for distintiva (≥4 letras):
    // "netflix" ensina, "bar" não.
    if (tokens.length === 1 && tokens[0].length < 4) continue;
    const sig = [...tokens].sort().join(" ");
    const t = new Date(r.date).getTime();
    const ageMonths = Number.isFinite(t) ? Math.max(0, (now - t) / (30 * DAY)) : 12;
    const weight = Math.pow(0.5, ageMonths / 3);

    let entry = bySig.get(sig);
    if (!entry) {
      entry = { sig, tokens: new Set(tokens), votes: new Map(), total: 0 };
      bySig.set(sig, entry);
    }
    const key = `${r.category_id}|${r.typeCode || ""}`;
    const v = entry.votes.get(key) || {
      category_id: r.category_id,
      typeCode: r.typeCode || null,
      expense_nature: null,
      weight: 0,
      count: 0,
      lastDate: -Infinity,
    };
    v.weight += weight;
    v.count += 1;
    if (!(t < v.lastDate)) {
      v.lastDate = t;
      v.expense_nature = r.expense_nature || v.expense_nature;
    }
    entry.votes.set(key, v);
    entry.total += weight;
  }

  const rules = [];
  for (const e of bySig.values()) {
    let best = null;
    for (const v of e.votes.values()) if (!best || v.weight > best.weight) best = v;
    rules.push({
      sig: e.sig,
      tokens: e.tokens,
      category_id: best.category_id,
      typeCode: best.typeCode,
      expense_nature: best.expense_nature,
      count: best.count,
      agreement: e.total ? best.weight / e.total : 1,
    });
  }
  return { rules, bySig: new Map(rules.map((r) => [r.sig, r])) };
}

// Encontra a regra aprendida para esta descrição. `amount` (opcional) evita
// aplicar uma regra de despesa a um reembolso do mesmo comerciante.
export function findLearnedCategory(index, description, amount) {
  if (!index?.rules?.length) return null;
  const tokens = merchantTokens(description);
  if (!tokens.length) return null;
  const dir = Math.sign(Number(amount) || 0);
  const compatible = (r) => !dir || !typeDirection(r.typeCode) || typeDirection(r.typeCode) === dir;

  const withConfidence = (rule, base) => ({
    ...rule,
    confidence: Math.min(0.99, base * (0.75 + 0.25 * rule.agreement) + Math.min(rule.count, 5) * 0.01),
  });

  // a) Assinatura exata
  const exact = index.bySig.get([...tokens].sort().join(" "));
  if (exact && compatible(exact)) return withConfidence(exact, 0.97);

  // b) Sobreposição de palavras (≥2 em comum e ≥60% do conjunto menor), ou
  //    regra de 1 palavra distintiva contida na descrição ("netflix" ⊂
  //    "netflix com amsterdam").
  const tset = new Set(tokens);
  let best = null;
  let bestScore = 0;
  for (const rule of index.rules) {
    if (!compatible(rule)) continue;
    let shared = 0;
    for (const t of rule.tokens) if (tset.has(t)) shared++;
    let score = 0;
    if (shared >= 2) {
      score = shared / Math.min(tset.size, rule.tokens.size);
    } else if (shared === 1 && rule.tokens.size === 1 && [...rule.tokens][0].length >= 5) {
      score = 0.7;
    }
    // Desempate: mais palavras partilhadas = assinatura mais específica
    score += shared * 0.001;
    if (score > bestScore) {
      bestScore = score;
      best = rule;
    }
  }
  if (!best || bestScore < 0.6) return null;
  return withConfidence(best, bestScore >= 0.999 ? 0.93 : 0.88);
}

// =================== 2) NOMES DAS CATEGORIAS (PAI / FILHO) ===================

const GENERIC_CAT_WORDS = new Set([
  "outros", "outro", "geral", "diversos", "extras", "extra", "varios", "casa",
  "pessoal", "compras", "despesas", "receitas", "poupanca", "fixas", "variaveis",
]);

// Alternativas de um nome de categoria: "Via Verde/Estacionamentos/Portagens"
// → ["via verde", "estacionamentos", "portagens"]; também a forma singular
// simples ("portagens" → "portagem", "restaurantes" → "restaurante").
function nameAlternatives(name) {
  const out = new Set();
  for (const part of String(name || "").split(/[\/+,&|]| e /i)) {
    const n = normText(part);
    if (n.length < 4 || GENERIC_CAT_WORDS.has(n)) continue;
    out.add(n);
    if (/ns$/.test(n)) out.add(n.replace(/ns$/, "m"));
    else if (/es$/.test(n) && n.length > 5) out.add(n.slice(0, -1)); // restaurantes → restaurante
    else if (/s$/.test(n) && n.length > 4) out.add(n.slice(0, -1));
  }
  return [...out];
}

// Procura, na descrição, o nome de uma das categorias do próprio utilizador
// (ex.: o utilizador tem a sub-categoria "Uber" dentro de "Transportes", ou
// "Continente" dentro de "Alimentação"). Devolve a categoria mais específica:
// uma sub-categoria (filho) ganha sempre à categoria-mãe (pai).
//
// categories: [{ id, name, parent_id, kind }]
// kinds: lista de "kind" aceites (ex.: ["expense"] para valores negativos)
export function matchCategoryByName(categories, description, kinds) {
  const d = ` ${normText(description)} `;
  if (d.trim().length < 3) return null;
  const allowed = new Set(kinds || ["expense", "income", "savings"]);
  const hasChild = new Set((categories || []).map((c) => c.parent_id).filter(Boolean));

  let best = null;
  for (const c of categories || []) {
    if (!allowed.has(c.kind)) continue;
    const isLeaf = !hasChild.has(c.id);
    for (const alt of nameAlternatives(c.name)) {
      if (!d.includes(` ${alt} `)) continue;
      // Pontuação: folhas primeiro, depois nomes mais longos (mais específicos)
      const score = (isLeaf ? 1000 : 0) + alt.length;
      if (!best || score > best.score) best = { category: c, isLeaf, score, matched: alt };
    }
  }
  if (!best) return null;
  return {
    id: best.category.id,
    isLeaf: best.isLeaf,
    matched: best.matched,
    confidence: best.isLeaf ? 0.88 : 0.65,
  };
}

// Caminho "Pai › Filho" para mostrar na revisão.
export function categoryPath(catById, id) {
  const c = id ? catById.get(id) : null;
  if (!c) return "";
  const p = c.parent_id ? catById.get(c.parent_id) : null;
  return p ? `${p.name} › ${c.name}` : c.name;
}

// =================== 3) DUPLICADOS NA BASE DE DADOS ===================

function dayDiff(a, b) {
  const ta = Date.parse(`${a}T00:00:00Z`);
  const tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Infinity;
  return Math.round(Math.abs(ta - tb) / DAY);
}

// Classifica a semelhança entre um movimento do extrato e um já registado.
// Devolve null se não for duplicado, ou { level: "certain" | "likely", score }.
export function scoreDuplicate(item, existing, { maxDays = 3 } = {}) {
  const amtItem = Math.abs(Number(item.amount) || 0);
  const amtEx = Math.abs(Number(existing.amount) || 0);
  if (!amtItem || Math.abs(amtItem - amtEx) > 0.005) return null;

  const dirItem = Math.sign(Number(item.amount) || 0);
  const dirEx = typeDirection(existing.typeCode);
  if (dirItem && dirEx && dirItem !== dirEx) return null;

  const days = dayDiff(item.date, existing.date);
  if (days > maxDays) return null;

  const sim = descriptionSimilarity(item.description, existing.description);

  // Mesmo dia + mesma descrição → certamente o mesmo movimento
  if (days === 0 && sim >= 0.5) return { level: "certain", score: 3 + sim, sim, days };
  // Datas de movimento vs. valor diferem 1-3 dias entre bancos/registos manuais
  if (sim >= 0.5) return { level: "likely", score: 2 + sim - days * 0.1, sim, days };
  // Mesmo dia e valor, descrição diferente: típico de um registo manual com
  // texto próprio ("Jantar com amigos" vs "Restaurante X")
  if (days === 0) return { level: "likely", score: 1 + sim, sim, days };
  return null;
}

// Emparelha (1 para 1) movimentos do extrato com movimentos já registados.
// Devolve Map<índiceDoItem, { existing, level, score, sim, days }>.
export function findDuplicateMatches(items, existingRows, opts) {
  const candidates = [];
  (items || []).forEach((item, i) => {
    (existingRows || []).forEach((ex, j) => {
      const s = scoreDuplicate(item, ex, opts);
      if (s) candidates.push({ i, j, ...s });
    });
  });
  // Melhores pares primeiro; cada registo existente só serve um item
  candidates.sort((a, b) => b.score - a.score);
  const usedItems = new Set();
  const usedExisting = new Set();
  const out = new Map();
  for (const c of candidates) {
    if (usedItems.has(c.i) || usedExisting.has(c.j)) continue;
    usedItems.add(c.i);
    usedExisting.add(c.j);
    out.set(c.i, { existing: existingRows[c.j], level: c.level, score: c.score, sim: c.sim, days: c.days });
  }
  return out;
}

// Intervalo de datas a pesquisar na BD para os itens do extrato (± margem).
export function dateWindow(items, marginDays = 3) {
  const ts = (items || [])
    .map((i) => Date.parse(`${i.date}T00:00:00Z`))
    .filter(Number.isFinite);
  if (!ts.length) return null;
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  return {
    from: iso(Math.min(...ts) - marginDays * DAY),
    to: iso(Math.max(...ts) + marginDays * DAY),
  };
}
