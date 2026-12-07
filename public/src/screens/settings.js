// src/screens/settings.js

import { repo } from "../lib/repo.js";
import { exportImportTemplate, getXLSX } from "./export-template.js";
import { validateImportFile, validateImportContent, validatePdfPageCount } from "../lib/import-validation.js";
import { saveTheme as saveGlobalTheme, loadTheme, DEFAULT_THEME, applyTheme } from "../lib/theme.js";
import { NotificationManager } from "../lib/notifications.js";
import { Toast, Modal } from "../lib/ui.js";
import {
  buildLearnedIndex,
  findLearnedCategory,
  matchCategoryByName,
  categoryPath,
  findDuplicateMatches,
  dateWindow,
} from "../lib/import-matching.js";
import { money, ymd, pad2, sum, loadScript, ensureChartStack, getJsPDF, toDataURL, palette } from "../lib/helpers.js";
import { validators } from "../lib/validators.js";
import { calculateHealthMetrics, getHealthStatus } from "../lib/healthMetrics.js";

export async function init({ sb, outlet } = {}) {
  // Import do gerador de template

  sb ||= window.sb;
  if (sb) await loadTheme(sb);
  outlet ||= document.getElementById("outlet");

  // =============== Ligação / sessão =====================
  async function preflight() {
    if (!navigator.onLine) throw new Error("Sem ligação à internet.");
    const {
      data: { session },
      error,
    } = await sb.auth.getSession();
    if (error) throw error;
    if (!session) throw new Error("Sessão expirada — faça login.");

    // ping rápido ao PostgREST
    const { error: pingErr } = await sb
      .from("transaction_types")
      .select("id", { head: true, count: "exact" })
      .limit(1);
    if (pingErr) throw new Error("Falha de ligação ao Supabase.");
  }
  const getUserId = async () => (await sb.auth.getUser()).data?.user?.id;

  // ================= Helpers base =======================

  // Check for password reset action
  setTimeout(() => {
    const params = new URLSearchParams(window.location.hash.split("?")[1]);
    if (params.get("action") === "reset_password") {
      const sec = document.getElementById("sec-password");
      if (sec) {
        sec.scrollIntoView({ behavior: "smooth" });
        sec.style.border = "2px solid var(--ui-fab-bg)"; // Highlight
        const inp = document.getElementById("set-new-pass");
        if (inp) inp.focus();
        Toast.info("Defina a nova palavra-passe aqui.");
      }
    }
  }, 500);

  const $ = (sel) =>
    (outlet && outlet.querySelector(sel)) || document.querySelector(sel);

  // =============== Tabs Navigation Logic =====================
  const tabBtns = outlet.querySelectorAll(".tab-btn");
  const tabContents = outlet.querySelectorAll(".tab-content");

  function activateTab(target) {
    const btn = Array.from(tabBtns).find((b) => b.dataset.tab === target);
    if (!btn) return;
    tabBtns.forEach(b => b.classList.toggle("active", b === btn));
    tabContents.forEach(c => {
      c.classList.toggle("active", c.id === `tab-${target}`);
    });
    if (target === "plano") {
      initStrategyLogic();
    }
  }

  tabBtns.forEach(btn => {
    btn.addEventListener("click", () => activateTab(btn.dataset.tab));
  });

  // Deep-link: #/settings?tab=plano abre diretamente no separador Estratégia
  const deepLinkTab = new URLSearchParams(location.hash.split("?")[1] || "").get("tab");
  if (deepLinkTab) activateTab(deepLinkTab);

  // ===== helpers de legenda/cores (para charts e PDF) =====
  // `palette()` importada de helpers.js — gera tons a partir da cor de destaque.

  function legendHTML(items) {
    if (!Array.isArray(items)) return "";
    return items.map((item) => {
      const pct = (Number(item.pct || 0) * 100).toFixed(1);
      return `
        <div style="display:flex; align-items:center; gap:8px; font-size:12px; margin-bottom:4px;">
          <div style="width:12px; height:12px; border-radius:3px; background:${item.color || '#64748b'};"></div>
          <div style="flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${item.label}</div>
          <div style="font-weight:700;">${pct}%</div>
        </div>
      `;
    }).join("");
  }

  //==== Mini cards ocultos na dashboard =====//
  // ===== MINI-CARDS SHELF (sincroniza com localStorage que a Dashboard usa) =====
  const HIDDEN_KEY = "wb:hiddenMiniCards";
  function getHiddenCards() {
    try {
      return JSON.parse(localStorage.getItem(HIDDEN_KEY) || "[]");
    } catch {
      return [];
    }
  }
  function setHiddenCards(arr) {
    localStorage.setItem(HIDDEN_KEY, JSON.stringify(arr || []));
  }
  function unhideCard(key) {
    setHiddenCards(getHiddenCards().filter((x) => x.key !== key));
    // notificar outras páginas/ecrãs
    window.dispatchEvent(
      new CustomEvent("wb:minicard:changed", {
        detail: { action: "unhide", key },
      }),
    );
  }
  function renderMiniShelf(root = document) {
    const shelf = root.querySelector("#mini-shelf");
    if (!shelf) return;
    const data = getHiddenCards();
    shelf.innerHTML = data.length
      ? ""
      : "<div class='muted'>Nenhum mini-card oculto.</div>";
    data.forEach(({ key, title }) => {
      const chip = document.createElement("div");
      chip.className = "mini-shelf__chip";
      chip.innerHTML = `<span>${title || key}</span>`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Mostrar";
      btn.title = "Voltar a mostrar na Dashboard";
      btn.addEventListener("click", () => {
        unhideCard(key);
        renderMiniShelf(root);
      });
      chip.appendChild(btn);
      shelf.appendChild(chip);
    });
  }

  // ================= Regularidades ======================
  const { data: regs } = await sb
    .from("regularities")
    .select("id,code,name_pt");
  const REG_BY_LABEL = new Map();
  const REG_LABEL_BY_ID = new Map();
  (regs || []).forEach((r) => {
    const codeKey = (r.code || "").toLowerCase();
    const nameKey = (r.name_pt || "").toLowerCase();
    REG_BY_LABEL.set(codeKey, r.id);
    if (nameKey) REG_BY_LABEL.set(nameKey, r.id);
    REG_LABEL_BY_ID.set(r.id, r.name_pt || r.code || String(r.id));
  });
  function regularityFromLabel(label) {
    const t = (label || "").toString().trim().toLowerCase();
    if (!t) return null;
    const alias = {
      diaria: "DAILY",
      diária: "DAILY",
      semanal: "WEEKLY",
      quinzenal: "BIWEEKLY",
      mensal: "MONTHLY",
      "2 em 2 meses": "BIMONTHLY",
      bimensal: "BIMONTHLY",
      trimestral: "QUARTERLY",
      anual: "YEARLY",
      unica: "ONCE",
      única: "ONCE",
    };
    const code = (alias[t] || t || "").toLowerCase();
    return REG_BY_LABEL.get(code) || REG_BY_LABEL.get(t) || null;
  }
  function inferRegularity(area, cat) {
    const s = `${area || ""} > ${cat || ""}`.toLowerCase();
    if (
      /(renda|mensalidad|seguro|tv|internet|nos|telem[óo]vel|empregada|pilates|gin[aá]sio)/.test(
        s,
      )
    )
      return REG_BY_LABEL.get("monthly");
    if (/(iuc|inspe[cç][aã]o|im[ií]vel|seguro.*sa[úu]de|f[eé]rias)/.test(s))
      return REG_BY_LABEL.get("yearly");
    return null;
  }

  // =============== IMPORTAÇÃO SMART (PDF/CSV) =======================

  // Config e State
  let parsedItems = [];
  let importCatOptions = "";

  // Smart Indexing
  let importCategories = [];
  let catById = new Map();
  let leafCatsExpense = [];
  let leafCatsIncome = [];
  let leafCatsSavings = [];

  // Helpers
  function escapeHtml(s) {
    return String(s || "")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function norm(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9 ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function findLeafByNameIncludes(kind, needle) {
    const n = norm(needle);
    if (!n) return null;
    const pool =
      kind === "expense"
        ? leafCatsExpense
        : kind === "income"
          ? leafCatsIncome
          : leafCatsSavings;
    // Preferência: nome igual > nome com essa palavra inteira > contém.
    // Evita que "NOS" apanhe uma categoria qualquer que contenha "nos".
    const wordRe = new RegExp(`(^| )${n}( |$)`);
    return (
      pool.find((c) => norm(c.name) === n) ||
      pool.find((c) => wordRe.test(norm(c.name))) ||
      (n.length >= 4 ? pool.find((c) => norm(c.name).includes(n)) : null) ||
      null
    );
  }

  // Categoria-mãe (pai) cujo nome corresponde a `needle` — usada quando o
  // utilizador não tem a sub-categoria sugerida, mas tem a categoria-mãe.
  function findParentByName(kind, needle) {
    const n = norm(needle);
    if (!n) return null;
    const parents = importCategories.filter(
      (c) => c.kind === kind && isParentCategory(c.id),
    );
    return (
      parents.find((c) => norm(c.name) === n) ||
      (n.length >= 4 ? parents.find((c) => norm(c.name).includes(n)) : null) ||
      null
    );
  }

  function findLeafExact(kind, exactName) {
    const pool =
      kind === "expense"
        ? leafCatsExpense
        : kind === "income"
          ? leafCatsIncome
          : leafCatsSavings;
    const ex = norm(exactName);
    return pool.find((c) => norm(c.name) === ex) || null;
  }

  // Tenta várias sub-categorias candidatas por ordem de preferência (da mais
  // específica à mais genérica) e devolve a primeira que existir na conta do
  // utilizador. Permite sugerir categorias de nicho (ex.: "Ginásio") sem
  // partir se o utilizador só tiver a categoria-mãe mais genérica (ex.:
  // "Lazer") criada.
  function findLeafFirstMatch(kind, candidateNames) {
    for (const name of candidateNames) {
      const cat = findLeafByNameIncludes(kind, name);
      if (cat) return cat;
    }
    // Nenhuma sub-categoria: tenta uma categoria-mãe com um desses nomes
    // (ex.: o utilizador tem "Alimentação" com filhos próprios, mas nenhum
    // chamado "Supermercado"). Fica na categoria-mãe ("Geral"), marcada para
    // rever — suggestCategory() baixa a confiança de sugestões em mães.
    for (const name of candidateNames) {
      const parent = findParentByName(kind, name);
      if (parent) return parent;
    }
    return null;
  }

  // Devolve a primeira sub-categoria (folha) de uma categoria-mãe cujo nome
  // contenha `parentNeedle` — ex.: 1ª filha de "Poupança". Usado como rede de
  // segurança quando a categoria-mãe em si não é selecionável (não é folha).
  function findLeafChildOfParentNamed(kind, parentNeedle) {
    const nParent = norm(parentNeedle);
    const parent = importCategories.find(
      (c) => c.kind === kind && !c.parent_id && norm(c.name).includes(nParent),
    );
    if (!parent) return null;
    const pool =
      kind === "expense"
        ? leafCatsExpense
        : kind === "income"
          ? leafCatsIncome
          : leafCatsSavings;
    return pool.find((c) => c.parent_id === parent.id) || null;
  }

  function guessCategoryForLine(description, amount) {
    const d = norm(description);
    const isIncome = amount > 0;
    const isSavings = /poupeup/.test(d);

    // 1) Internal/Savings
    // --- PoupeUp (FORÇAR: TRF P/ = Saída | TRF DE = Entrada) ---
    // Nota: "TRF" pode já ter sido removido pelo normalizeDescription (import
    // de PDF normaliza a descrição antes de chamar esta função), por isso o
    // prefixo "trf" é sempre opcional nestas duas regras.
    // TRF DE PoupeUp -> Entrada (INCOME) -> sugerir "Extras" (editável)
    if (/\b(trf\s+)?de\s+poupeup\b/.test(d)) {
      const extras = findLeafByNameIncludes("income", "Extras");
      return extras
        ? { id: extras.id, confidence: 0.75, skip: false, forceType: "INCOME" }
        : { id: null, confidence: 0.4, skip: false, forceType: "INCOME" };
    }

    // TRF P/ PoupeUp -> dinheiro a sair da conta corrente para a poupança.
    // Importante: isto tem de aterrar sempre numa sub-categoria de poupança
    // (folha) para que a transação fique com type_id=SAVINGS — só assim é
    // que entra no cálculo de "computeSavingsForGoal" e atualiza as Metas/
    // Objetivos. Se ficar sem categoria (ex.: "Poupança" só existe como
    // categoria-mãe, sem ser ela própria uma folha), a transação cai no
    // fallback de EXPENSE/INCOME por sinal do valor — e o objetivo nunca
    // é atualizado.
    if (/\b(trf\s+)?p\/\s*poupeup\b/.test(d) || /\b(trf\s+)?p\s+poupeup\b/.test(d)) {
      // 1) Tenta apanhar o fundo específico pelo nome que surge a seguir a
      // "PoupeUp" no extrato (ex.: "TRF P/ PoupeUp Fundo de Emergência",
      // "TRF P/ PoupeUp Férias"), para creditar logo a meta certa.
      const fundCandidates = [];
      if (/emergencia/.test(d)) fundCandidates.push("Fundo de Emergência", "Emergência");
      if (/ferias/.test(d)) fundCandidates.push("Férias");
      if (/investimento/.test(d)) fundCandidates.push("Investimento");
      if (/margem livre/.test(d)) fundCandidates.push("Margem Livre");
      if (/mensal/.test(d)) fundCandidates.push("Poupança Mensal");
      const fundLeaf = findLeafFirstMatch("savings", fundCandidates);

      // 2) Sem nome de fundo reconhecível: cai para "Poupança" se essa for
      // uma folha, depois para a 1ª sub-categoria de "Poupança" (caso seja
      // só uma categoria-mãe, como a criada no assistente de diagnóstico),
      // e por fim para qualquer categoria de poupança existente — mas nunca
      // deixa cair para fora de "savings".
      const pouLeaf =
        fundLeaf ||
        findLeafExact("savings", "Poupança") ||
        findLeafChildOfParentNamed("savings", "Poupança") ||
        leafCatsSavings[0] ||
        null;

      // forceType garante type_id=SAVINGS mesmo que a conta ainda não tenha
      // nenhuma categoria de poupança criada (category_id fica null nesse
      // caso, mas a transação continua a contar como poupança).
      return pouLeaf
        ? { id: pouLeaf.id, confidence: fundLeaf ? 0.9 : 0.7, skip: false, forceType: "SAVINGS" }
        : { id: null, confidence: 0.2, skip: false, forceType: "SAVINGS" };
    }

    if (isSavings) {
      // fallback for other savings if any
      return { id: null, confidence: 0.2 };
    }

    // 2) Income
    if (isIncome) {
      if (/vencimento|ordenado|salary/.test(d)) {
        const cat = findLeafByNameIncludes("income", "Ordenado");
        return cat
          ? { id: cat.id, confidence: 0.95 }
          : { id: null, confidence: 0.2 };
      }
      if (/explic/.test(d)) {
        const cat = findLeafByNameIncludes("income", "Explicações");
        return cat
          ? { id: cat.id, confidence: 0.9 }
          : { id: null, confidence: 0.2 };
      }
      const extras = findLeafByNameIncludes("income", "Extras");
      return extras
        ? { id: extras.id, confidence: 0.6 }
        : { id: null, confidence: 0.2 };
    }

    // 3) Expenses

    // --- Combustível (marcas + termos genéricos de estação de serviço) ---
    if (
      !/galp (energia|power)/.test(d) && // fatura de luz/gás da Galp, não combustível
      /(galp|\bbp\b|repsol|cepsa|prio\b|\bq8\b|petrogal|combust|gasolina|gasoleo|\bdiesel\b|est servico|estacao de servico|\bposto\b)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", [
        "Combustível",
        "Automóvel",
        "Carro",
        "Transportes",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.85 }
        : { id: null, confidence: 0.2 };
    }
    if (/(via verde|viaverde|portag|estacion|\bparque\b|parking|\bempark\b|\bsaba\b)/.test(d)) {
      const cat = findLeafFirstMatch("expense", [
        "Via Verde/Estacionamentos/Portagens",
        "Via Verde",
        "Estacionamento",
        "Transportes",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.9 }
        : { id: null, confidence: 0.2 };
    }
    if (/\bemel\b/.test(d)) {
      const cat = findLeafFirstMatch("expense", [
        "EMEL",
        "Via Verde/Estacionamentos/Portagens",
        "Estacionamento",
        "Transportes",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.9 }
        : { id: null, confidence: 0.2 };
    }

    // --- Condomínio ---
    if (/condominio/.test(d)) {
      const cat = findLeafFirstMatch("expense", ["Condomínio", "Casa"]);
      return cat
        ? { id: cat.id, confidence: 0.9 }
        : { id: null, confidence: 0.3 };
    }

    // --- Seguro de Saúde (marcas de seguradoras de saúde) ---
    if (/(\bmedis\b|multicare|advancecare|\bokmedis\b)/.test(d)) {
      const cat = findLeafFirstMatch("expense", [
        "Seguro de Saúde",
        "Seguros",
        "Saúde",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.9 }
        : { id: null, confidence: 0.3 };
    }

    // --- Seguros gerais (automóvel, habitação, vida, etc.) ---
    if (
      /(\bageas\b|fidelidade|tranquilidade|lusitania|allianz|generali|\bzurich\b|liberty seguros|real seguros|ok teleseguro|\btranquilidade\b)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", ["Seguros", "Casa"]);
      return cat
        ? { id: cat.id, confidence: 0.85 }
        : { id: null, confidence: 0.3 };
    }

    // --- Subscrições / Streaming / Software ---
    if (
      /(netflix|spotify|\bhbo\b|\bdisney\b|amazon prime|youtube premium|google one|\bicloud\b|dropbox|microsoft 365|office 365|\badobe\b|apple com)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", [
        "Subscrições",
        "Streaming",
        "Lazer",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.85 }
        : { id: null, confidence: 0.3 };
    }

    // --- Ginásio / Fitness ---
    if (
      /(ginasio|fitness|holmes place|\bsolinca\b|fitness hut|rockets pro|power clinic|\bpilates\b|\byoga\b|crossfit)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", [
        "Ginásio",
        "Desporto",
        "Saúde",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.8 }
        : { id: null, confidence: 0.3 };
    }

    // --- Lavandaria / Limpeza a seco ---
    if (/(5.?a.?sec|5 ?sec\b|lavandaria|limpeza a seco)/.test(d)) {
      const cat = findLeafFirstMatch("expense", [
        "Lavandaria",
        "Serviços Domésticos",
        "Casa",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.8 }
        : { id: null, confidence: 0.3 };
    }

    // --- Cinema / Lazer cultural ---
    if (/(\bcinemas?\b|\bteatro\b|bilheteira|\bconcertos?\b)/.test(d)) {
      const cat = findLeafFirstMatch("expense", ["Cinema", "Lazer"]);
      return cat
        ? { id: cat.id, confidence: 0.8 }
        : { id: null, confidence: 0.3 };
    }

    // --- Comissões e taxas bancárias (manutenção de conta, imposto do selo,
    // anuidade de cartão) — comuns a qualquer banco, não só Santander ---
    if (
      /(manutencao de conta|imposto do selo|\bcomissao\b|comissoes bancarias|anuidade (do )?cartao|taxa de servico)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", [
        "Comissões Bancárias",
        "Despesas Bancárias",
        "Impostos",
        "Outros",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.85 }
        : { id: null, confidence: 0.3 };
    }

    // --- Correios / Encomendas ---
    if (/(\bctt\b|correios|\bdpd\b|chronopost|\bgls\b)/.test(d)) {
      const cat = findLeafFirstMatch("expense", ["Correios", "Casa", "Outros"]);
      return cat
        ? { id: cat.id, confidence: 0.75 }
        : { id: null, confidence: 0.3 };
    }

    // --- Transportes públicos / Viagens ---
    if (
      /(\bmetro\b|\bcp\b|fertagus|transtejo|\bcarris\b|flixbus|rede expressos|\bferries\b|\bferry\b|comboio)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", [
        "Transportes Públicos",
        "Transportes",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.8 }
        : { id: null, confidence: 0.3 };
    }

    // --- Cuidados Pessoais (antes da Saúde genérica, para não cair em "clínica") ---
    if (
      /(clinica do pelo|cabeleireiro|barbearia|estetica|manicure|pedicure|\bspa\b|depilacao)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", [
        "Cuidados Pessoais",
        "Pessoal",
        "Saúde",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.8 }
        : { id: null, confidence: 0.3 };
    }

    // --- Lojas de eletrodomésticos/eletrónica/desporto/vestuário/casa ---
    if (/(\bworten\b|\bfnac\b|media markt|radio popular)/.test(d)) {
      const cat = findLeafFirstMatch("expense", [
        "Eletrodomésticos",
        "Compras",
        "Casa",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.75 }
        : { id: null, confidence: 0.3 };
    }
    if (/(decathlon|sport ?zone|forum sport)/.test(d)) {
      const cat = findLeafFirstMatch("expense", ["Desporto", "Compras"]);
      return cat
        ? { id: cat.id, confidence: 0.75 }
        : { id: null, confidence: 0.3 };
    }
    if (
      /(el corte ingles|\bzara\b|bershka|pull.{0,3}bear|\bprimark\b|\bh ?m\b|\bikea\b)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", ["Vestuário", "Compras"]);
      return cat
        ? { id: cat.id, confidence: 0.7 }
        : { id: null, confidence: 0.3 };
    }

    // --- Supermercado / Mercearia (marcas + lojas de bairro + especialistas) ---
    if (
      /(continente|pingo doce|lidl|aldi|auchan|intermarche|minipreco|meu super|boa vizinhanca|supermerc|\bmercearia\b|\btalho\b|peixaria|frutaria|\bfruta|\bhorta\b)/.test(
        d,
      )
    ) {
      const cat = findLeafFirstMatch("expense", [
        "Supermercado",
        "Alimentação",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.85 }
        : { id: null, confidence: 0.2 };
    }
    if (/(restaurant|\bcafe\b|\bbar\b|pizzaria|\bpizza\b|\bsushi\b|marisqueira|\btasca\b|churrasqueira|gelataria|snack ?bar|padaria|pastelaria|confeitaria|doceria|\bdoces?\b|uber ?eats|\bglovo\b|bolt food|\bzomato\b)/.test(d)) {
      // Cafés/pastelarias vão primeiro para "Cafés" se o utilizador a tiver
      const isCafe = /(\bcafe\b|\bbar\b|snack ?bar|padaria|pastelaria|confeitaria)/.test(d);
      const cat = findLeafFirstMatch(
        "expense",
        isCafe
          ? ["Cafés/Bar de rua", "Cafés", "Restaurantes", "Restauração", "Alimentação"]
          : ["Restaurantes", "Restauração", "Cafés/Bar de rua", "Alimentação"],
      );
      return cat ? { id: cat.id, confidence: 0.75 } : { id: null, confidence: 0.2 };
    }
    // Palavras inteiras: sem \b, "nos" apanhava "Santos", "gas" apanhava
    // "Vegas" e "agua" apanhava "Aguas Livres Hotel" sem ser água.
    if (/\b(nos|vodafone|meo|digi|uzo|moche|woo)\b/.test(d)) {
      const cat = findLeafFirstMatch("expense", [
        "NOS",
        "Telemóvel",
        "Internet",
        "Telecomunicações",
        "Comunicações",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.8 }
        : { id: null, confidence: 0.2 };
    }
    if (/\b(edp|gold energy|endesa|iberdrola|galp energia|goldenergy|electric\w*|eletricidade|energia|gas natural|\bgas\b)\b/.test(d)) {
      const cat = findLeafFirstMatch("expense", [
        "Luz + Gás",
        "Luz",
        "Eletricidade",
        "Energia",
        "Gás",
        "Casa",
      ]);
      return cat
        ? { id: cat.id, confidence: 0.8 }
        : { id: null, confidence: 0.2 };
    }
    if (/\b(epal|aguas? de|smas|\bagua\b)/.test(d)) {
      const cat = findLeafFirstMatch("expense", ["Água", "Àgua", "Casa"]);
      return cat
        ? { id: cat.id, confidence: 0.8 }
        : { id: null, confidence: 0.2 };
    }
    if (
      /(farmacia|medic|hospital|clinica|consulta|fisioter|pilates|seguro de saude)/.test(
        d,
      )
    ) {
      const med = findLeafByNameIncludes("expense", "Medicamentos");
      if (med && /(farmacia|medic)/.test(d))
        return { id: med.id, confidence: 0.8 };
      const cons = findLeafByNameIncludes("expense", "Consultas Médicas");
      if (cons && /(consulta|clinica|hospital)/.test(d))
        return { id: cons.id, confidence: 0.75 };
      const fisio = findLeafByNameIncludes("expense", "Fisioterapia");
      if (fisio && /fisioter/.test(d)) return { id: fisio.id, confidence: 0.8 };
      const seg = findLeafByNameIncludes("expense", "Seguro de Saúde");
      if (seg && /seguro/.test(d)) return { id: seg.id, confidence: 0.8 };
      const saude = findLeafByNameIncludes("expense", "Saúde");
      return saude
        ? { id: saude.id, confidence: 0.55 }
        : { id: null, confidence: 0.2 };
    }

    const other =
      findLeafByNameIncludes("expense", "Outro") ||
      findLeafByNameIncludes("expense", "Outros");
    return other
      ? { id: other.id, confidence: 0.35 }
      : { id: null, confidence: 0.2 };
  }

  function resolveExpenseNature(catObj, description) {
    if (!catObj) return null; // If no category, we default to resolve later or variable
    if (catObj.kind !== "expense") return null;

    // 1) Direct on category
    if (catObj.nature === "fixed" || catObj.nature === "variable")
      return catObj.nature;

    // 2) Heuristics (Description) - "Mixed parent" fix (PRIORITY OVER PARENT)
    // Heuristics: débitos diretos, seguros, mensalidades/quotas, assinaturas,
    // prestações e serviços recorrentes tipicamente contratados (ginásio,
    // condomínio, empregada doméstica, streaming/software por assinatura).
    const d = String(description || "").toLowerCase();
    if (
      /\bdd\b|\bdebito direto\b|\bseguro\b|\bmensal\b|\bmensalidade\b|\brenda\b|\bprestacao\b|\bassinatura\b|\bsubscri|\bquota\b|\banuidade\b|\bcondominio\b|\bginasio\b|\bempregada\b|\bnetflix\b|\bspotify\b|google one|\bicloud\b|manutencao de conta|imposto do selo|\bcomissao\b/.test(
        d,
      )
    )
      return "fixed";

    // 3) Inherit from parent (Lower priority)
    const parent = catObj.parent_id ? catById.get(catObj.parent_id) : null;
    if (parent?.nature === "fixed" || parent?.nature === "variable")
      return parent.nature;

    // 4) Existing Regularity Heuristic
    const regId = inferRegularity(parent?.name, catObj.name);
    if (regId) return "fixed";

    // 5) Fallback
    return "variable";
  }

  function normalizeDescription(raw) {
    let s = String(raw || "").trim();
    // Basic cleanup. "TRF.?\s*IMED\.?" (Santander: "TRF.IMED.") tem de vir
    // antes de "TRF\.?" sozinho, senão só se remove o "TRF" e fica o "IMED."
    // pendurado na descrição.
    s = s.replace(
      /^(COMPRA|PAGAMENTO|MB WAY|TRANSF\.?|TRF\.?\s*IMED\.?|TRF\.?|DEBITO|CREDITO)\s+/i,
      "",
    );
    // Remove código de terminal POS que fica logo a seguir ao tipo de
    // movimento, ex.: "COMPRA 0375 PINGO DOCE" → "Pingo doce", ou
    // "COMPRA *8003 GALETO BIA" → "Galeto bia" (Santander usa "*" + código).
    s = s.replace(/^\*?\d{3,4}\s+/, "");
    s = s.replace(/\s+(TERM|TERM\.|TERMINAL)\s+\d+/i, "");
    s = s.replace(/\s+DATA\s+\d{2}[-/]\d{2}/i, "");
    s = s.replace(/\s+\d{2}[:]\d{2}/, "");
    s = s.replace(/\s+PT$/i, "");
    s = s.replace(/\s+/g, " ");
    return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  }

  // =============== APRENDIZAGEM DE CLASSIFICAÇÕES ====================
  // Em vez de depender só de regras fixas por palavra-chave, a importação
  // passa a "lembrar-se" da categoria (e tipo/natureza) que o utilizador
  // escolheu da última vez para o mesmo comerciante — seja em que banco
  // for, e mesmo que o extrato do mês seguinte venha de outro banco com
  // outro layout. Isto fecha o ciclo: quanto mais o utilizador corrige
  // uma importação, melhor fica a seguinte.

  // A lógica (assinatura do comerciante, votação com peso para as
  // classificações recentes, regras de 1 palavra distintiva como "Netflix")
  // vive em lib/import-matching.js para poder ser testada.
  let learnedIndex = null;

  async function loadLearnedMerchantRules() {
    if (learnedIndex) return learnedIndex;

    const since = new Date();
    since.setMonth(since.getMonth() - 18);
    const sinceStr = since.toISOString().slice(0, 10);

    // Paginado: o PostgREST corta em 1000 linhas por pedido.
    const rows = [];
    const PAGE = 1000;
    for (let from = 0; from < 20000; from += PAGE) {
      const { data, error } = await sb
        .from("transactions")
        .select("description,category_id,expense_nature,date,transaction_types(code)")
        .not("category_id", "is", null)
        .gte("date", sinceStr)
        .order("date", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error || !data) break;
      rows.push(...data);
      if (data.length < PAGE) break;
    }

    learnedIndex = buildLearnedIndex(
      rows.map((r) => ({
        description: r.description,
        category_id: r.category_id,
        typeCode: r.transaction_types?.code || null,
        expense_nature: r.expense_nature || null,
        date: r.date,
      })),
    );
    return learnedIndex;
  }

  // Tipos de categoria que fazem sentido para o sinal do valor.
  function kindsForAmount(amount) {
    return amount > 0 ? ["income", "savings"] : ["expense", "savings"];
  }

  function isParentCategory(id) {
    return !!id && importCategories.some((c) => c.parent_id === id);
  }

  // Ordem de reconhecimento de categoria (pai/filho) de um movimento:
  //   1) o que o utilizador já escolheu antes para o mesmo comerciante
  //   2) o nome de uma sub-categoria do próprio utilizador na descrição
  //      (ex.: tem "Uber" dentro de "Transportes")
  //   3) regras fixas por palavra-chave (marcas conhecidas)
  //   4) o nome de uma categoria-mãe na descrição, se as regras não
  //      encontraram nada melhor que "Outros"
  function suggestCategory(item, validCategoryIds) {
    const learned = findLearnedCategory(learnedIndex, item.description, item.amount);
    if (learned && validCategoryIds.has(learned.category_id)) {
      return {
        id: learned.category_id,
        confidence: learned.confidence,
        forceType: learned.typeCode || undefined,
        expense_nature: learned.expense_nature || undefined,
        source: "learned",
      };
    }

    const guess = guessCategoryForLine(item.description, item.amount);
    if (guess.skip) return guess;
    // Regras que forçam o tipo (PoupeUp → Poupança) ganham sempre ao nome:
    // são elas que garantem que a transferência atualiza as Metas.
    if (guess.forceType) return { ...guess, source: "rules" };

    const kinds = kindsForAmount(item.amount);
    const byName = matchCategoryByName(importCategories, item.description, kinds);
    if (byName?.isLeaf) {
      return { id: byName.id, confidence: byName.confidence, source: "name" };
    }

    // Uma sugestão que aterrou numa categoria-mãe (sem sub-categoria
    // correspondente) fica sempre para rever.
    if (isParentCategory(guess.id)) guess.confidence = Math.min(guess.confidence, 0.65);

    if (byName && (!guess.id || guess.confidence < 0.5)) {
      return { id: byName.id, confidence: byName.confidence, source: "name" };
    }
    return { ...guess, source: "rules" };
  }

  // Load Categories (Lazy)
  async function loadImportCategories() {
    if (importCatOptions && importCategories.length) return;

    // Fetch
    const { data } = await sb
      .from("categories")
      .select("id,name,parent_id,kind,nature,expense_nature_default")
      .order("name");
    if (!data) return;

    importCategories = data;
    catById = new Map(data.map((c) => [c.id, c]));

    // Build Indexes
    const hasChild = new Set(
      importCategories.map((c) => c.parent_id).filter(Boolean),
    );
    const leaves = importCategories.filter((c) => !hasChild.has(c.id));

    leafCatsExpense = leaves.filter((c) => c.kind === "expense");
    leafCatsIncome = leaves.filter((c) => c.kind === "income");
    leafCatsSavings = leaves.filter((c) => c.kind === "savings");

    // Build Select HTML
    const parents = data.filter((c) => !c.parent_id);
    const children = data.filter((c) => c.parent_id);

    let html = '<option value="">(Sem categoria)</option>';

    parents.forEach((p) => {
      html += `<optgroup label="${escapeHtml(p.name)}">`;
      html += `<option value="${p.id}">${escapeHtml(p.name)} (Geral)</option>`;
      children
        .filter((c) => c.parent_id === p.id)
        .forEach((c) => {
          html += `<option value="${c.id}">${escapeHtml(c.name)}</option>`;
        });
      html += `</optgroup>`;
    });
    importCatOptions = html;
  }

  // Populate Account Select
  async function loadAccounts() {
    const sel = $("#imp-account");
    if (!sel || sel.children.length > 0) return;
    const { data } = await sb.from("accounts").select("id,name").order("name");
    if (data) {
      sel.innerHTML = data
        .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`)
        .join("");
      // Select "Conta Principal" if exists
      const prim = data.find((a) => a.name.includes("Principal"));
      if (prim) sel.value = prim.id;
    }
  }

  // === PARSERS ===

  // Premium Helper: String Normalization (Accents + Lowercase)
  function premiumNormalize(s) {
    return String(s || "")
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .trim()
      .toLowerCase();
  }

  // Premium Helper: Excel Date to ISO
  function excelDateToISO(val) {
    if (!val) return null;
    if (typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val)) return val;
    // Handle DD/MM/YYYY
    if (typeof val === "string" && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(val)) {
      const [d, m, y] = val.split("/");
      return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
    }
    // Handle Serial
    const serial = Number(val);
    if (!isNaN(serial) && serial > 30000) {
      const utc_days = Math.floor(serial - 25569);
      const utc_value = utc_days * 86400;
      return new Date(utc_value * 1000).toISOString().slice(0, 10);
    }
    return null;
  }

  // Premium Helper: Load Maps for Deterministic Resolution
  async function getPremiumMaps() {
    const [accs, cats, regs, pms, sts, tts] = await Promise.all([
      sb.from("accounts").select("id, name"),
      sb.from("categories").select("id, name, parent_id, kind"),
      sb.from("regularities").select("id, name_pt"),
      sb.from("payment_methods").select("id, name_pt"),
      sb.from("statuses").select("id, name_pt"),
      sb.from("transaction_types").select("id, code"),
    ]);

    const findCat = (nameStr, kind) => {
      const normName = premiumNormalize(nameStr);
      const parts = normName.split(">").map((p) => p.trim());

      if (parts.length > 1) {
        // Parent > Child
        const pName = parts[0];
        const cName = parts[1];
        const parent = cats.data.find(
          (c) =>
            !c.parent_id &&
            premiumNormalize(c.name) === pName &&
            c.kind === kind,
        );
        if (!parent) return null;
        return (
          cats.data.find(
            (c) =>
              c.parent_id === parent.id && premiumNormalize(c.name) === cName,
          ) || null
        );
      } else {
        // Simple name
        return (
          cats.data.find(
            (c) => premiumNormalize(c.name) === normName && c.kind === kind,
          ) || null
        );
      }
    };

    return {
      accounts: new Map(accs.data.map((r) => [premiumNormalize(r.name), r.id])),
      categories: findCat,
      regularities: new Map(
        regs.data.map((r) => [premiumNormalize(r.name_pt), r.id]),
      ),
      methods: new Map(
        pms.data.map((r) => [premiumNormalize(r.name_pt), r.id]),
      ),
      statuses: new Map(
        sts.data.map((r) => [premiumNormalize(r.name_pt), r.id]),
      ),
      types: new Map(tts.data.map((r) => [premiumNormalize(r.code), r.id])),
    };
  }

  function isWiseBudgetTemplate(headers) {
    const required = ["Data", "Tipo", "Conta", "Categoria", "Montante"];
    const normHeaders = headers.map((h) => premiumNormalize(h));
    return required.every((r) => normHeaders.includes(premiumNormalize(r)));
  }

  async function parseWiseBudgetFile(rows, maps, headers) {
    const col = (name) => {
      const idx = headers.findIndex(
        (h) => premiumNormalize(h) === premiumNormalize(name),
      );
      return idx;
    };

    const res = [];
    for (let i = 2; i < rows.length; i++) {
      // Skip headers and hints
      const r = rows[i];
      if (!r || r.length === 0) continue;

      const tipoStr = String(r[col("Tipo")] || "").toUpperCase();
      const kind =
        tipoStr === "INCOME"
          ? "income"
          : tipoStr === "SAVINGS"
            ? "savings"
            : "expense";

      const cat = maps.categories(r[col("Categoria")], kind);
      const accId = maps.accounts.get(premiumNormalize(r[col("Conta")]));

      const item = {
        date: excelDateToISO(r[col("Data")]),
        amount: Number(r[col("Montante")] || 0),
        description: r[col("Descrição")] || (cat ? cat.name : "Importação"),
        category_id: cat ? cat.id : null,
        account_id: accId || null,
        type_id:
          maps.types.get(premiumNormalize(tipoStr)) ||
          maps.types.get(premiumNormalize("EXPENSE")),
        regularity_id:
          maps.regularities.get(premiumNormalize(r[col("Regularidade")])) ||
          null,
        payment_method_id:
          maps.methods.get(premiumNormalize(r[col("Método")])) || null,
        status_id:
          maps.statuses.get(premiumNormalize(r[col("Estado")])) || null,
        expense_nature:
          tipoStr === "EXPENSE"
            ? premiumNormalize(r[col("Natureza")]) === "fixed"
              ? "fixed"
              : "variable"
            : null,
        location: r[col("Localização")] || null,
        notes: r[col("Notas")] || null,
        selected: true,
        confidence: cat && accId ? 1.0 : 0.5,
        _isPremium: true,
      };

      if (tipoStr === "EXPENSE") item.amount = -Math.abs(item.amount);
      res.push(item);
    }
    return res;
  }

  // CSV Parser (Generic with Header Detection)
  async function parseCSV(file) {
    try {
      const text = await file.text();
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length < 2) throw new Error("Ficheiro CSV vazio ou inválido.");

      const res = [];
      const sep = text.includes(";") ? ";" : ",";

      // Header detection
      const firstLine = lines[0].split(sep).map(h => h.trim().replace(/^"|"$/g, ""));
      const normHeaders = firstLine.map(h => h.toLowerCase());
      
      const dateIdx = normHeaders.findIndex(h => h.includes("data") || h.includes("date"));
      const amountIdx = normHeaders.findIndex(h => h.includes("valor") || h.includes("montante") || h.includes("quant") || h.includes("amount"));
      const descIdx = normHeaders.findIndex(h => h.includes("descritivo") || h.includes("descricao") || h.includes("description") || h.includes("memo"));

      const startIdx = (dateIdx !== -1 || amountIdx !== -1) ? 1 : 0;

      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        if (line.length < 5) continue;
        const cols = line.split(sep).map((c) => c.trim().replace(/^"|"$/g, ""));

        // Use detected indices or fallback to heuristic
        let dIdx = dateIdx !== -1 ? dateIdx : cols.findIndex((c) => /^\d{2,4}[-/]\d{2}[-/]\d{2,4}$/.test(c));
        if (dIdx === -1) continue;

        let aIdx = amountIdx !== -1 ? amountIdx : -1;
        if (aIdx === -1) {
          // Heuristic for amount
          const amountCols = cols.map((c, idx) => {
            if (idx === dIdx) return null;
            const clean = c.replace(/[€\s]/g, "").replace(",", ".");
            return !isNaN(Number(clean)) && c.length > 0 ? Number(clean) : null;
          });
          aIdx = amountCols.findIndex((v) => v !== null && v !== 0);
        }

        if (aIdx === -1) continue;

        let amount = Number(cols[aIdx].replace(/[€\s]/g, "").replace(",", "."));
        if (isNaN(amount)) continue;

        let desc = "";
        if (descIdx !== -1 && cols[descIdx]) {
          desc = cols[descIdx];
        } else {
          const strCols = cols.filter((c, idx) => idx !== dIdx && idx !== aIdx && c.length > 2);
          desc = strCols.join(" ") || "Movimento Importado";
        }

        let dStr = cols[dIdx];
        if (dStr.match(/^\d{2}[-/]\d{2}[-/]\d{4}$/)) {
          const [d, m, y] = dStr.split(/[-/]/);
          dStr = `${y}-${m}-${d}`;
        }

        res.push({
          date: dStr,
          amount: amount,
          description: desc,
          selected: true,
        });
      }
      return res;
    } catch (e) {
      console.error("CSV Parse Error:", e);
      throw new Error("Erro ao ler CSV: " + e.message);
    }
  }

  // === ACTIVO BANK PARSER HELPERS ===
  function parseMoneyPt(s) {
    // "1 955.26" -> 1955.26
    return Number(String(s).replace(/\s+/g, "").replace(",", "."));
  }

  function saveImportDraft() {
    if (parsedItems && parsedItems.length > 0) {
      localStorage.setItem("wb:import:draft", JSON.stringify(parsedItems));
    } else {
      localStorage.removeItem("wb:import:draft");
    }
  }

  function loadImportDraft() {
    const saved = localStorage.getItem("wb:import:draft");
    if (!saved) return;
    try {
      const data = JSON.parse(saved);
      if (Array.isArray(data) && data.length > 0) {
        parsedItems = data;
        renderReviewList();
      }
    } catch (e) {
      console.warn("Falha ao restaurar rascunho:", e);
    }
  }

  function isNoiseLine(u) {
    return (
      u.includes("SALDO INICIAL") ||
      u.includes("SALDO FINAL") ||
      u.includes("SALDO DISPONIVEL") ||
      u.includes("A TRANSPORTAR") ||
      u.includes("TRANSPORTE") ||
      u.includes("ULTRAPASSAGEM DE CREDITO") ||
      u.startsWith("DATA") ||
      u.startsWith("LANC") ||
      u.startsWith("EXT.") ||
      u.startsWith("CONTA SIMPLES") ||
      u.startsWith("EXTRATO DE") ||
      u.startsWith("VALOR") ||
      u.startsWith("DESCRITIVO") ||
      u.startsWith("DEBITO") ||
      u.startsWith("CREDITO") ||
      u.startsWith("SALDO")
    );
  }

  function parseActivoBankDateMD(token, year) {
    // "1.30" -> 2026-01-30
    const m = token.match(/^(\d{1,2})\.(\d{2})$/);
    if (!m) return null;
    const month = Number(m[1]);
    const day = Number(m[2]);
    if (!month || !day) return null;
    const mm = String(month).padStart(2, "0");
    const dd = String(day).padStart(2, "0");
    return `${year}-${mm}-${dd}`;
  }

  function inferSignFromText(descUpper) {
    if (
      descUpper.startsWith("CRED.") ||
      descUpper.includes("TRANSFERENCIA - VENCIMENTO") ||
      descUpper.includes("PAGAMENTO DE VENCIMENTO") ||
      descUpper.includes("TRF. DE ") ||
      descUpper.includes("TRF DE ") ||
      descUpper.includes("TRF. P/O ") ||
      descUpper.includes("TRF MB WAY DE ") ||
      descUpper.includes("MB WAY DE ") ||
      descUpper.includes("DEPOSITO") ||
      descUpper.includes("CREDITO")
    )
      return +1;
    return -1; // Default expense
  }

  // PDF Parser using pdf.js -> ActivoBank Logic
  // PDF Parser using pdf.js -> ActivoBank Logic (Geometric + Text)
  async function readAsArrayBufferSafe(file) {
    if (file.arrayBuffer) {
      try {
        const ab = await file.arrayBuffer();
        if (ab && ab.byteLength > 0) return ab;
      } catch (e) {
        console.warn("file.arrayBuffer failed, falling back to FileReader", e);
      }
    }
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onerror = () =>
        reject(
          new Error("Não foi possível ler o ficheiro (FileReader error)."),
        );
      r.onload = () => resolve(r.result);
      r.readAsArrayBuffer(file);
    });
  }

  // ── Perfis de banco ──────────────────────────────────────────────────
  // Cada perfil sabe (1) reconhecer se o PDF lhe pertence, (2) opcionalmente
  // ler cabeçalhos de colunas por página, (3) reconhecer a linha de uma
  // transação e (4) decidir o sinal (débito/crédito). Adicionar um banco novo
  // é criar um perfil novo em BANK_PROFILES — não é preciso tocar no resto.
  const ACTIVOBANK_PROFILE = {
    id: "activobank",
    detect(allTextUpper) {
      if (/ACTIVOBANK/.test(allTextUpper)) return true;
      return (
        /D[EÉ]BITO/.test(allTextUpper) &&
        /CR[EÉ]DITO/.test(allTextUpper) &&
        /LANC/.test(allTextUpper)
      );
    },
    // Descobre a posição (x) das colunas Débito/Crédito nesta página, se existirem
    detectHeaders(items, ctx) {
      const debitItem = items.find((it) => /D[EÉ]BITO/i.test(it.clean));
      const creditItem = items.find((it) => /CR[EÉ]DITO/i.test(it.clean));
      if (debitItem) ctx.xDebit = debitItem.x;
      if (creditItem) ctx.xCredit = creditItem.x;
    },
    // Formato ActivoBank: "M.DD  M.DD  DESCRIÇÃO ..." (mês sem zero à esquerda)
    matchDateLine(raw) {
      const m = raw.trim().match(/^(\d{1,2}\.\d{2})\s+(\d{1,2}\.\d{2})\s+(.+)$/);
      if (!m) return null;
      return { dateToken: m[1], rest: m[3] };
    },
    parseDate: parseActivoBankDateMD,
    determineSign({ amountItem, rest, moneyRegex, currentBalanceStr, mov, ctx }) {
      let sign = -1;

      // Estratégia A: geometria das colunas Débito/Crédito
      if (amountItem && ctx.xDebit > 0 && ctx.xCredit > 0) {
        const mid = (ctx.xDebit + ctx.xCredit) / 2;
        sign = amountItem.x > mid ? 1 : -1;
      } else {
        // Estratégia B: heurística de texto
        const cleanDesc = rest.replace(moneyRegex, "");
        sign = inferSignFromText(cleanDesc.toUpperCase());
      }

      // Estratégia C: validação pelo saldo (desempate final)
      if (currentBalanceStr && ctx.lastExtractedBalance !== null) {
        const curBal = parseMoneyPt(currentBalanceStr);
        const diff = curBal - ctx.lastExtractedBalance;
        if (Math.abs(Math.abs(diff) - mov) < 0.02) {
          sign = diff > 0 ? 1 : -1;
        }
      }

      if (currentBalanceStr) {
        ctx.lastExtractedBalance = parseMoneyPt(currentBalanceStr);
      }

      return sign;
    },
  };

  // Formato Santander Totta: "DD-MM DD-MM DESCRIÇÃO ... VALOR SALDO", com o
  // valor já escrito com sinal explícito (ex.: "-2,99" a débito, "15,00" a
  // crédito) — ao contrário do ActivoBank, não há colunas separadas de
  // Débito/Crédito nem é preciso heurística de texto: o sinal vem direto do
  // próprio valor, o que até torna este perfil mais simples e fiável.
  const SANTANDER_PROFILE = {
    id: "santander",
    detect(allTextUpper) {
      return (
        /SANTANDER/.test(allTextUpper) ||
        /TRF\.?\s*IMED/.test(allTextUpper) ||
        /FACILIDADE DE DESCOBERTO/.test(allTextUpper)
      );
    },
    detectHeaders() {}, // não depende de geometria de colunas
    // "03-08  03-08  COMPRA ESTRANG*8003 APPLE.COM/BILL" (dia-mês, hífen, sem ano)
    matchDateLine(raw) {
      const m = raw
        .trim()
        .match(/^(\d{1,2}-\d{1,2})\s+(\d{1,2}-\d{1,2})\s+(.+)$/);
      if (!m) return null;
      return { dateToken: m[1], rest: m[3] };
    },
    parseDate(token, year) {
      const m = token.match(/^(\d{1,2})-(\d{1,2})$/);
      if (!m) return null;
      const day = Number(m[1]);
      const month = Number(m[2]);
      if (!day || !month || month > 12 || day > 31) return null;
      const mm = String(month).padStart(2, "0");
      const dd = String(day).padStart(2, "0");
      return `${year}-${mm}-${dd}`;
    },
    determineSign({ targetMoneyStr }) {
      return targetMoneyStr && targetMoneyStr.trim().startsWith("-") ? -1 : 1;
    },
  };

  // Fallback para extratos de bancos ainda não suportados: não depende de
  // cabeçalhos de colunas nem de um formato de data fixo. Todos os itens
  // ficam marcados como baixa confiança (badge "Rever" na UI de revisão)
  // porque o sinal é sempre uma heurística de texto, sem geometria/saldo.
  const GENERIC_PROFILE = {
    id: "generic",
    detect: () => true, // último recurso: só é usado se nenhum perfil específico reconhecer o PDF
    detectHeaders() {},
    // Aceita "DD.MM", "DD/MM", "DD-MM", com ou sem ano — um único par data+descrição por linha
    matchDateLine(raw) {
      const m = raw
        .trim()
        .match(/^(\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?)\s+(.+)$/);
      if (!m) return null;
      return { dateToken: m[1], rest: m[2] };
    },
    parseDate(token, year) {
      const m = token.match(/^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?$/);
      if (!m) return null;
      let day = Number(m[1]);
      let month = Number(m[2]);
      let y = m[3] ? Number(m[3]) : year;
      if (y < 100) y += 2000;
      // Se o "mês" não é válido mas o "dia" é, provavelmente estão trocados
      if (month > 12 && day <= 12) [day, month] = [month, day];
      if (!month || !day || month > 12 || day > 31) return null;
      const mm = String(month).padStart(2, "0");
      const dd = String(day).padStart(2, "0");
      return `${y}-${mm}-${dd}`;
    },
    determineSign({ rest, moneyRegex }) {
      const cleanDesc = rest.replace(moneyRegex, "");
      return inferSignFromText(cleanDesc.toUpperCase());
    },
  };

  const BANK_PROFILES = [ACTIVOBANK_PROFILE, SANTANDER_PROFILE];

  // Deteta pares de movimentos que parecem a mesma transferência a aparecer
  // duas vezes (ex.: transferência entre "Conta Simples" e "Conta PoupeUp" no
  // mesmo extrato ActivoBank) e desmarca-os por defeito, sinalizados na UI
  // para o utilizador confirmar antes de importar.
  function flagInternalTransfers(items, primaryAccountLabel) {
    const STOPWORDS = new Set(["TRF", "P", "DE", "O", "A", "PARA", "EUR", "LDA", "SA"]);
    const tokenize = (desc) =>
      new Set(
        String(desc || "")
          .toUpperCase()
          .split(/[^A-ZÀ-Ú0-9]+/)
          .filter((t) => t.length > 2 && !STOPWORDS.has(t)),
      );

    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      if (a._internalTransferPair) continue;
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        if (b._internalTransferPair) continue;
        if (Math.sign(a.amount) === Math.sign(b.amount)) continue;
        if (Math.abs(Math.abs(a.amount) - Math.abs(b.amount)) > 0.01) continue;

        const da = new Date(a.date).getTime();
        const db = new Date(b.date).getTime();
        if (!Number.isFinite(da) || !Number.isFinite(db)) continue;
        if (Math.abs(da - db) > 86400000 * 2) continue; // até 2 dias (lançamento vs. valor)

        const ta = tokenize(a.description);
        const tb = tokenize(b.description);
        let overlap = 0;
        ta.forEach((t) => {
          if (tb.has(t)) overlap++;
        });
        if (overlap === 0) continue;

        a._internalTransferPair = true;
        b._internalTransferPair = true;

        // Se o par pertence à mesma conta (ou não sabemos a que conta cada um
        // pertence), é provavelmente o mesmo movimento a aparecer duas vezes —
        // desmarcamos os dois por segurança. Se pertencerem a contas diferentes
        // do mesmo extrato, a exclusão de quem não é a conta principal já foi
        // feita antes desta função correr; não mexemos na conta principal aqui.
        const sameAccount =
          !primaryAccountLabel || a._accountLabel === b._accountLabel;
        if (sameAccount) {
          a.selected = false;
          b.selected = false;
        }
      }
    }
    return items;
  }

  async function parsePDF(input) {
    if (!window.pdfjsLib) {
      throw new Error("Biblioteca PDF não carregada. Verifique a internet.");
    }
    if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
      pdfjsLib.GlobalWorkerOptions.workerSrc =
        "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    }

    let loadingTask;
    try {
      let arrayBuffer;
      if (input instanceof ArrayBuffer) {
        arrayBuffer = input;
      } else {
        setImpInfo("A carregar PDF na memória...");
        arrayBuffer = await readAsArrayBufferSafe(input);
      }

      setImpInfo("A analisar estrutura do PDF...");
      loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
      const pdf = await loadingTask.promise;
      validatePdfPageCount(pdf.numPages);
      setImpInfo(`PDF carregado. ${pdf.numPages} páginas.`);

      let fullTextDebug = [];
      let totalPDFTextItems = 0;

      // Passo 1: extrai items/linhas de todas as páginas (comum a qualquer banco)
      const pages = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        setImpInfo(`A ler página ${i}/${pdf.numPages}...`);
        const page = await pdf.getPage(i);
        const textContent = await page.getTextContent();

        if (textContent && textContent.items) {
          totalPDFTextItems += textContent.items.length;
        }

        const items = textContent.items
          .map((item) => ({
            str: item.str,
            clean: item.str.trim(),
            x: item.transform[4],
            y: item.transform[5],
            w: item.width,
          }))
          .sort((a, b) => {
            // Sort by Y (desc) then X (asc)
            if (Math.abs(a.y - b.y) < 5) return a.x - b.x;
            return b.y - a.y;
          });

        const lines = [];
        let currentLine = null;
        for (const it of items) {
          if (!it.clean) continue;
          if (!currentLine || Math.abs(currentLine.y - it.y) > 5) {
            currentLine = { y: it.y, items: [it], text: it.str };
            lines.push(currentLine);
          } else {
            currentLine.items.push(it);
            currentLine.text += " " + it.str;
          }
        }

        fullTextDebug.push(...lines.map((l) => l.text));
        pages.push({ items, lines });
      }

      // Passo 2: escolhe o perfil de banco com base no texto completo do documento
      const allTextUpper = fullTextDebug.join(" ").toUpperCase();
      const profile =
        BANK_PROFILES.find((p) => p.detect(allTextUpper)) || GENERIC_PROFILE;

      // Passo 3: processa as transações com o perfil escolhido
      const res = [];
      const ctx = {
        xDebit: 0,
        xCredit: 0,
        lastExtractedBalance: null,
        // Alguns extratos (ex. "Extrato Combinado" ActivoBank) trazem mais do que
        // uma conta/sub-conta no mesmo PDF (ex. "Conta Simples" + "Conta PoupeUp").
        // Guardamos a primeira conta encontrada como "principal" — é a que o
        // utilizador está a importar — para depois sabermos qual dos lados de uma
        // transferência interna manter selecionado.
        currentAccountLabel: null,
        primaryAccountLabel: null,
      };
      // (?<![\d.,]) evita que o casamento comece a meio de outro número — sem
      // isto, um ano ("Ferias 2026 150.00") "empresta" dígitos ao valor
      // seguinte (150.00 -> 26150.00). (?<!\d-) evita começar logo a seguir a
      // um hífen de código de referência ("CACEM 2735-001 104.41" não deve
      // virar 1104.41). O "-?" inicial permite capturar o sinal quando o
      // banco já o escreve no próprio valor (ex. Santander: "-2,99"), sem
      // reabrir a porta ao bug do código de referência: um hífen só entra no
      // valor se NÃO vier logo a seguir a um dígito (ou seja, só quando é
      // mesmo um sinal, não um separador de código).
      const moneyRegex = /(?<![\d.,])(?<!\d-)(-?\d{1,3}(?:[\s\xa0]\d{3})*(?:[.,]\d{2}))/g;

      for (const page of pages) {
        profile.detectHeaders(page.items, ctx);

        // Extrai o ano da página ("EXTRATO DE 202X/MM/DD..."); default = ano atual
        let pageYear = new Date().getFullYear();
        const yearLine = page.lines.find((l) =>
          /EXTRATO.*(\d{4})\/\d{2}\/\d{2}/i.test(l.text),
        );
        if (yearLine) {
          const m = yearLine.text.match(/(\d{4})\/\d{2}\/\d{2}/);
          if (m) pageYear = Number(m[1]);
        } else {
          // Fallback genérico (bancos sem o formato "EXTRATO DE AAAA/MM/DD"):
          // usa o ano da primeira data completa "DD/MM/AAAA" ou "DD-MM-AAAA"
          // encontrada na página (comum em cabeçalhos de período de outros bancos).
          for (const l of page.lines) {
            const m = l.text.match(/\b\d{1,2}[-/]\d{1,2}[-/](\d{4})\b/);
            if (m) {
              pageYear = Number(m[1]);
              break;
            }
          }
        }

        for (const line of page.lines) {
          const raw = line.text;
          const u = raw.toUpperCase().trim();

          // Cabeçalho de conta/sub-conta (ex.: "CONTA SIMPLES N. 123..." ou
          // "CONTA POUPEUP N. 456..."). Nunca é uma transação — só atualiza o
          // rótulo da conta corrente para as linhas seguintes.
          const acctMatch = raw.match(/^CONTA\s+([A-ZÀ-Ú]+(?:\s+[A-ZÀ-Ú]+)?)\s+N\.?\s*\d/i);
          if (acctMatch) {
            ctx.currentAccountLabel = acctMatch[1].trim().toUpperCase();
            if (!ctx.primaryAccountLabel) {
              ctx.primaryAccountLabel = ctx.currentAccountLabel;
            }
            continue;
          }

          if (isNoiseLine(u)) continue;

          const dateMatch = profile.matchDateLine(raw);
          if (!dateMatch) continue;
          const { dateToken, rest } = dateMatch;

          const allMatches = [...raw.matchAll(moneyRegex)];
          const itemsAfterDate = allMatches.filter((m) => m.index > 10);
          const monies = itemsAfterDate.map((x) => x[1]);
          if (monies.length < 1) continue;

          // If there are at least 2 money values, the last one is the balance.
          const targetMoneyStr =
            monies.length >= 2 ? monies[monies.length - 2] : monies[0];
          const currentBalanceStr =
            monies.length >= 2 ? monies[monies.length - 1] : null;

          // mov é sempre a magnitude (valor absoluto): o sinal real vem de
          // profile.determineSign(), nunca diretamente do texto capturado —
          // mesmo quando o banco já escreve o sinal no valor (Santander).
          const mov = Math.abs(parseMoneyPt(targetMoneyStr));
          if (!Number.isFinite(mov) || mov === 0) continue;

          const amountMatch = itemsAfterDate.find((m) =>
            m[1].includes(targetMoneyStr),
          );
          const amountItem = amountMatch
            ? line.items.find(
                (it) =>
                  it.x >= amountMatch.index - 5 && it.x <= amountMatch.index + 5,
              )
            : line.items.find((it) => it.str.includes(targetMoneyStr));

          const sign = profile.determineSign({
            amountItem,
            rest,
            moneyRegex,
            currentBalanceStr,
            targetMoneyStr,
            mov,
            ctx,
          });

          // Clean Description
          let desc = rest
            .replace(moneyRegex, "")
            .replace(/\s{2,}/g, " ")
            .trim();
          if (desc.length < 3) continue;

          const isoDate = profile.parseDate(dateToken, pageYear);
          if (!isoDate) continue;

          const normalizedDesc = normalizeDescription(desc);
          const finalAmount = mov * sign;

          // Prevention: Check if already in the session's review list
          const isDup = parsedItems.some(
            (existing) =>
              existing.date === isoDate &&
              Math.abs(existing.amount - finalAmount) < 0.01 &&
              existing.description === normalizedDesc,
          );

          if (!isDup) {
            res.push({
              date: isoDate,
              amount: finalAmount,
              description: normalizedDesc,
              selected: true,
              _accountLabel: ctx.currentAccountLabel,
              _lowConfidenceSource: profile.id === "generic",
            });
          }
        }
      }

      // Extratos com mais do que uma conta/sub-conta no mesmo PDF (ex.: "Conta
      // Simples" + "Conta PoupeUp"): por defeito só importamos a conta principal
      // (a primeira encontrada no documento). Movimentos de outras contas ficam
      // visíveis na revisão mas desmarcados, para não misturar saldos de contas
      // que não estás a acompanhar na app.
      if (ctx.primaryAccountLabel) {
        res.forEach((item) => {
          if (item._accountLabel && item._accountLabel !== ctx.primaryAccountLabel) {
            item.selected = false;
            item._otherAccount = true;
          }
        });
      }

      flagInternalTransfers(res, ctx.primaryAccountLabel);


      if (res.length === 0) {
        const info = document.getElementById("imp-info");

        // Detetar se é digitalização
        if (totalPDFTextItems < 50) {
          if (info)
            info.innerHTML =
              "<b>Atenção:</b> Este PDF parece ser uma digitalização (imagem).<br>A app precisa de texto selecionável. Tente exportar o extrato como CSV ou PDF original (não 'Digitalizar').";
          return [];
        }

        const dbg =
          "<br><b>Debug (5 linhas):</b><br>" +
          fullTextDebug.slice(0, 5).map(escapeHtml).join("<br>");
        if (info)
          info.innerHTML = "Não foi possível identificar movimentos neste extrato. " + dbg;
      }

      return res;
    } finally {
      if (loadingTask) {
        try { await loadingTask.destroy(); }
        catch { console.warn('Não foi possível libertar o processador PDF.'); }
      }
    }
  }

  // === DUPLICADOS JÁ REGISTADOS NA BASE DE DADOS ===

  // Procura, na BD, movimentos já registados com o mesmo valor e data
  // próxima (±3 dias) e descrição parecida. Cada item duplicado fica com
  // `_dup` (o registo existente) e `dupAction` (keep | replace | both).
  async function detectDuplicatesInDb(items) {
    const win = dateWindow(items, 3);
    if (!win) return 0;

    const existing = [];
    const PAGE = 1000;
    for (let from = 0; from < 20000; from += PAGE) {
      const { data, error } = await sb
        .from("transactions")
        .select("id,date,amount,description,category_id,expense_nature,account_id,transaction_types(code)")
        .gte("date", win.from)
        .lte("date", win.to)
        .order("date", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) {
        console.warn("Não foi possível verificar duplicados:", error);
        return 0;
      }
      existing.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }
    if (!existing.length) return 0;

    const rows = existing.map((r) => ({ ...r, typeCode: r.transaction_types?.code || null }));
    const matches = findDuplicateMatches(items, rows);
    const validCategoryIds = new Set(importCategories.map((c) => c.id));

    items.forEach((item, i) => {
      const m = matches.get(i);
      if (!m) {
        delete item._dup;
        delete item.dupAction;
        return;
      }
      const ex = m.existing;
      const dir = ex.typeCode === "INCOME" ? 1 : -1;
      item._dup = {
        id: ex.id,
        level: m.level,
        date: ex.date,
        description: ex.description,
        signedAmount: dir * Math.abs(Number(ex.amount) || 0),
        categoryPath: categoryPath(catById, ex.category_id),
      };
      item.dupAction = "keep";
      item.selected = false;

      // O utilizador já classificou este movimento: usa essa classificação,
      // para que "Substituir" não apague a categoria que escolheu.
      if (!item._isPremium && !item.category_id && ex.category_id && validCategoryIds.has(ex.category_id)) {
        item.category_id = ex.category_id;
        item.confidence = 1;
        item._guessed = true;
        if (ex.typeCode) item.forceType = ex.typeCode;
        if (ex.expense_nature) item.expense_nature = ex.expense_nature;
      }
    });
    return matches.size;
  }

  // Pergunta o que fazer com os duplicados encontrados e aplica a escolha.
  async function askDuplicateAction(items) {
    const dups = items.filter((i) => i._dup);
    if (!dups.length) return;
    const certain = dups.filter((i) => i._dup.level === "certain").length;
    const likely = dups.length - certain;
    const parts = [];
    if (certain) parts.push(`<b>${certain}</b> ${certain === 1 ? "igual" : "iguais"}`);
    if (likely) parts.push(`<b>${likely}</b> ${likely === 1 ? "muito parecido" : "muito parecidos"} (mesmo valor, data ou descrição ligeiramente diferente)`);

    const choice = await Modal.choose({
      title: "Movimentos já registados",
      message: `Dos ${items.length} movimentos do extrato, ${dups.length === 1 ? "1 já existe" : `${dups.length} já existem`} na base de dados: ${parts.join(" e ")}.<br><br>O que queres fazer?`,
      options: [
        { value: "keep", label: "Manter os existentes (não importar estes)", primary: true },
        { value: "replace", label: "Substituir pelos do extrato" },
        { value: "review", label: "Decidir um a um" },
      ],
    });

    if (choice === "replace") {
      dups.forEach((i) => {
        i.dupAction = "replace";
        i.selected = true;
      });
    } else {
      // "keep", "review" ou fechar o diálogo: por defeito, não duplicar.
      dups.forEach((i) => {
        i.dupAction = "keep";
        i.selected = false;
      });
    }
    if (choice === "review") {
      Toast.info("Os duplicados estão assinalados a laranja — escolhe em cada um.");
    }
  }

  // === UI & INTERACTION ===

  // Render List
  async function renderReviewList() {
    const area = $("#imp-review-area");
    const list = $("#imp-list");
    const info = $("#imp-info");
    const btnConf = $("#imp-confirm");

    if (!area || !list) return;

    if (parsedItems.length === 0) {
      area.style.display = "none";
      if (info) info.textContent = "Nenhuma transação encontrada.";
      return;
    }

    await Promise.all([loadImportCategories(), loadLearnedMerchantRules()]);
    const validCategoryIds = new Set(importCategories.map((c) => c.id));
    area.style.display = "block";
    if (btnConf) btnConf.disabled = false;
    if (info)
      info.textContent = `${parsedItems.length} movimentos encontrados.`;

    // Apply guesses and filtering
    const finalItems = [];

    parsedItems.forEach((item) => {
      if (item._isPremium) {
        // Deterministic items don't need guessing
        finalItems.push(item);
        return;
      }

      if (!item._normalized) {
        item.description = normalizeDescription(item.description);
        item._normalized = true;
      }

      // Sugere a categoria só uma vez: se o utilizador escolher depois
      // "(Sem categoria)", um novo render não volta a sobrepor a escolha.
      if (!item.category_id && !item._guessed) {
        const guess = suggestCategory(item, validCategoryIds);
        if (guess.skip) return; // Skip item entirely

        item._guessed = true;
        item.category_id = guess.id;
        item.confidence = guess.confidence;
        item._learned = guess.source === "learned";
        item._byName = guess.source === "name";
        if (guess.forceType) item.forceType = guess.forceType;
        if (guess.expense_nature) item.expense_nature = guess.expense_nature;
      }

      // Ensure expense_nature is set (default) if category belongs to expense
      // This runs on first pass or if category changes.
      // But we only want to set it if undefined so we don't overwrite user choice?
      // Actually, if we change category, we probably should re-evaluate nature unless manual?
      // For now, let's just ensure it has a value for rendering.
      if (item.expense_nature === undefined) {
        const cObj = importCategories.find((c) => c.id === item.category_id);
        item.expense_nature = resolveExpenseNature(cObj, item.description);
      }

      finalItems.push(item);
    });

    // Update global parsedItems to only show valid ones
    parsedItems = finalItems;

    if (parsedItems.length === 0) {
      area.style.display = "none";
      if (info)
        info.textContent =
          "Nenhuma transação válida encontrada (itens ignorados removidos).";
      return;
    }

    if (info) {
      const nDup = parsedItems.filter((i) => i._dup).length;
      const nReplace = parsedItems.filter((i) => i._dup && i.dupAction === "replace").length;
      info.textContent =
        `${parsedItems.length} movimentos encontrados.` +
        (nDup ? ` ${nDup} já registados (${nReplace} a substituir, ${nDup - nReplace} mantidos/ambos).` : "");
    }

    list.innerHTML = parsedItems
      .map((item, idx) => {
        const isLowConf = (item.confidence || 0) < 0.75 || item._lowConfidenceSource;
        const borderStyle = isLowConf
          ? "border-left: 4px solid var(--orange-400);"
          : "border-left: 4px solid var(--green-500);";
        const badge = isLowConf
          ? `<span style="background:var(--red-100); color:var(--red-600); font-size:10px; padding:2px 6px; border-radius:4px; font-weight:bold">Rever</span>`
          : ``;
        const transferBadge = item._internalTransferPair
          ? `<span style="background:var(--border); color:var(--text); font-size:10px; padding:2px 6px; border-radius:4px; font-weight:bold; margin-left:4px" title="Valores e datas coincidem com outro movimento deste extrato — pode ser uma transferência entre as tuas próprias contas.">Transf. interna?</span>`
          : ``;
        const otherAccountBadge = item._otherAccount
          ? `<span style="background:var(--border); color:var(--muted); font-size:10px; padding:2px 6px; border-radius:4px; font-weight:bold; margin-left:4px" title="Este movimento pertence a outra conta do mesmo extrato, não à conta principal detetada. Fica desmarcado por defeito.">Outra conta</span>`
          : ``;
        const learnedBadge = item._learned
          ? `<span style="background:var(--green-100); color:var(--green-700); font-size:10px; padding:2px 6px; border-radius:4px; font-weight:bold; margin-left:4px" title="Categorizado automaticamente porque escolheste esta categoria para o mesmo comerciante numa importação anterior.">Lembrado</span>`
          : ``;
        const byNameBadge = item._byName
          ? `<span style="background:var(--green-100); color:var(--green-700); font-size:10px; padding:2px 6px; border-radius:4px; font-weight:bold; margin-left:4px" title="A descrição contém o nome de uma das tuas categorias.">Pelo nome</span>`
          : ``;
        const dup = item._dup;
        const dupBadge = dup
          ? `<span style="background:var(--orange-100, #ffedd5); color:var(--orange-700, #c2410c); font-size:10px; padding:2px 6px; border-radius:4px; font-weight:bold; margin-left:4px" title="Já existe um movimento igual ou muito parecido na base de dados.">${dup.level === "certain" ? "Duplicado" : "Possível duplicado"}</span>`
          : ``;
        const dupHtml = dup
          ? `<div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; font-size:12px; background:#fff7ed; border:1px dashed var(--orange-400, #fb923c); border-radius:6px; padding:6px 8px">
               <span style="flex:1; min-width:180px">Já registado: <b>${escapeHtml(dup.date)}</b> · ${escapeHtml(dup.description || "(sem descrição)")} · <b>${money(dup.signedAmount)}</b>${dup.categoryPath ? ` · <span style="color:var(--muted)">${escapeHtml(dup.categoryPath)}</span>` : ""}</span>
               <select class="imp-dup" data-idx="${idx}" style="font-size:12px; padding:3px; border-radius:4px; border:1px solid #ddd">
                 <option value="keep" ${item.dupAction === "keep" ? "selected" : ""}>Manter o existente (não importar)</option>
                 <option value="replace" ${item.dupAction === "replace" ? "selected" : ""}>Substituir pelo do extrato</option>
                 <option value="both" ${item.dupAction === "both" ? "selected" : ""}>Importar também (ficam os dois)</option>
               </select>
             </div>`
          : ``;
        const pathLabel = categoryPath(catById, item.category_id);

        // Check if categorized as Savings (Badge Blue)
        let catBadge = "";
        let isExpense = false;

        const catObj = importCategories.find((c) => c.id === item.category_id);
        if (catObj) {
          if (catObj.kind === "savings") {
            catBadge = `<span style="background:var(--blue-100); color:var(--blue-700); font-size:10px; padding:2px 6px; border-radius:4px; font-weight:bold; margin-left:4px">Poupança</span>`;
          } else if (catObj.kind === "expense") {
            isExpense = true;
          }
        }

        // OR fallback to amount < 0 if no category yet (though we force guess)
        if (!catObj && item.amount < 0) isExpense = true;

        // Nature Select (Fixed/Variable) - Only for expenses
        let natureHtml = "";
        if (isExpense) {
          const nat = item.expense_nature || "variable";
          natureHtml = `
              <select class="imp-nature" data-idx="${idx}" style="font-size:10px; padding:2px; border:1px solid #ddd; border-radius:4px; max-width:70px;">
                  <option value="variable" ${nat === "variable" ? "selected" : ""}>Var</option>
                  <option value="fixed" ${nat === "fixed" ? "selected" : ""}>Fixa</option>
              </select>
            `;
        }
        return `
            <div class="card" style="padding:10px; display:grid; gap:6px; background:${item.selected ? "#fff" : "#f0f0f0"}; ${borderStyle}">
               <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:4px">
                  <label style="display:flex; align-items:center; gap:8px; font-weight:600; font-size:14px; margin:0">
                     <input type="checkbox" ${item.selected ? "checked" : ""} data-idx="${idx}" class="imp-cb">
                     ${item.date}
                     ${badge} ${dupBadge} ${catBadge} ${learnedBadge} ${byNameBadge} ${transferBadge} ${otherAccountBadge}
                  </label>
                  <div style="display:flex; align-items:center; gap:6px">
                      ${natureHtml}
                      <input type="number" value="${item.amount.toFixed(2)}" class="imp-amt" data-idx="${idx}"
                             style="width:100px; text-align:right; padding:4px; font-weight:bold; color:var(--text)">
                  </div>
               </div>

               <div style="display:flex; gap:6px; align-items:center">
                 <input type="text" value="${escapeHtml(item.description)}" class="imp-desc" data-idx="${idx}"
                        style="font-size:13px; padding:6px; flex:1; border:1px solid #ddd; border-radius:4px">
                 <select class="imp-cat" data-idx="${idx}" style="width:140px; font-size:12px; padding:4px; border-radius:4px; border:1px solid #ddd; background: ${isLowConf ? "#fff7ed" : "#fff"}">
                    ${importCatOptions.replace(`value="${item.category_id}"`, `value="${item.category_id}" selected`)}
                 </select>
               </div>
               ${pathLabel ? `<div style="font-size:11px; color:var(--muted); margin-top:-2px">${escapeHtml(pathLabel)}</div>` : ""}
               ${dupHtml}
            </div>`;
      })
      .join("");

    // Bind events
    list.querySelectorAll(".imp-cb").forEach(
      (el) =>
        (el.onchange = (e) => {
          const idx = e.target.dataset.idx;
          const item = parsedItems[idx];
          item.selected = e.target.checked;
          // Num duplicado, a caixa e a escolha andam juntas: marcar = importar
          // a substituir o existente (o mais seguro); desmarcar = manter.
          if (item._dup) {
            item.dupAction = e.target.checked ? "replace" : "keep";
            renderReviewList();
            return;
          }
          e.target.closest(".card").style.background = e.target.checked
            ? "#fff"
            : "#f0f0f0";
          saveImportDraft();
        }),
    );
    list.querySelectorAll(".imp-dup").forEach(
      (el) =>
        (el.onchange = (e) => {
          const item = parsedItems[e.target.dataset.idx];
          item.dupAction = e.target.value;
          item.selected = e.target.value !== "keep";
          renderReviewList();
        }),
    );
    list
      .querySelectorAll(".imp-desc")
      .forEach(
        (el) =>
          (el.oninput = (e) => {
            parsedItems[e.target.dataset.idx].description = e.target.value;
            saveImportDraft();
          }),
      );
    list
      .querySelectorAll(".imp-amt")
      .forEach(
        (el) =>
          (el.onchange = (e) => {
            parsedItems[e.target.dataset.idx].amount = Number(e.target.value);
            saveImportDraft();
          }),
      );
    list.querySelectorAll(".imp-cat").forEach(
      (el) =>
        (el.onchange = (e) => {
          const it = parsedItems[e.target.dataset.idx];
          it.category_id = e.target.value || null;
          // Escolha manual: deixa de precisar de revisão, e o tipo passa a
          // vir da categoria escolhida (não de uma sugestão anterior).
          it.confidence = 1;
          it._learned = false;
          it._byName = false;
          if (it.category_id) delete it.forceType;
          // Remove warning style on manual change
          e.target.style.background = "#fff";

          // Re-evaluate nature default when category changes (if user hasn't explicitly set it? Hard to track. Let's just update default)
          const catObj = importCategories.find((c) => c.id === e.target.value);
          const defNature = resolveExpenseNature(
            catObj,
            parsedItems[e.target.dataset.idx].description,
          );
          parsedItems[e.target.dataset.idx].expense_nature = defNature;

          // Must re-render to show/hide nature select or update value
          renderReviewList();
          saveImportDraft();
        }),
    );
    list.querySelectorAll(".imp-nature").forEach(
      (el) =>
        (el.onchange = (e) => {
          parsedItems[e.target.dataset.idx].expense_nature = e.target.value;
          saveImportDraft();
        }),
    );

    // Persist list state
    saveImportDraft();
  }

  // Event Listeners

  // Show Android tip if on mobile
  const isMobile = /android|iphone|ipad|mobi/i.test(navigator.userAgent);
  const androidTip = $("#imp-android-tip");
  if (isMobile && androidTip) androidTip.style.display = "block";

  // Helper: make sure pdfjsLib worker is always initialised (critical for Android/PWA)
  function ensurePdfWorker() {
    if (window.pdfjsLib && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
      pdfjsLib.GlobalWorkerOptions.workerSrc =
        "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    }
  }
  ensurePdfWorker();

  // Feedback imediato no file selection
  $("#imp-file")?.addEventListener("change", () => {
    const fileInput = $("#imp-file");
    const info = $("#imp-info");
    const btnProcess = $("#imp-process");

    const f = fileInput.files?.[0];
    if (!f) {
      if (info) info.textContent = "";
      return;
    }

    const mb = (f.size / (1024 * 1024)).toFixed(1);

    try {
      validateImportFile(f);
    } catch (error) {
      if (info) info.textContent = error.message;
      if (btnProcess) btnProcess.disabled = true;
      return;
    }

    let msg = `Selecionado: ${f.name} (${mb} MB)`;
    if (f.size > 12 * 1024 * 1024) msg += " — ficheiro grande; pode ser lento no telemóvel.";

    if (info) info.textContent = msg;
    if (btnProcess) btnProcess.disabled = false;
  });

  function setImpInfo(msg) {
    const el = $("#imp-info");
    if (el) el.textContent = msg;
  }

  $("#imp-process")?.addEventListener("click", async () => {
    const file = $("#imp-file")?.files?.[0];
    if (!file) return alert("Por favor, selecione um ficheiro primeiro.");

    const btn = $("#imp-process");
    // const info = $("#imp-info"); // Usar setImpInfo

    try {
      btn.disabled = true;
      btn.textContent = "A processar...";
      setImpInfo("A preparar ficheiro...");

      validateImportFile(file);

      // Make sure pdf.js worker is still configured (can be cleared after SW update)
      ensurePdfWorker();

      setImpInfo("A preparar ficheiro...");
      const ab = await readAsArrayBufferSafe(file);
      const format = validateImportContent(file, ab);

      if (format === 'pdf') {
        setImpInfo("Detetado PDF por assinatura binária. A ler...");
        await new Promise((r) => setTimeout(r, 100)); // 100ms — Android needs more time to render UI
        parsedItems = await parsePDF(ab);
      } else {
        setImpInfo("A analisar ficheiro de dados...");
        const XLSX = await getXLSX();
        if (!XLSX) throw new Error("Biblioteca Excel não carregada.");

        const wb = XLSX.read(ab, { type: "array" });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        if (!sheet) throw new Error('O ficheiro não contém uma folha de movimentos válida.');
        const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 });

        if (rows.length < 1) throw new Error("Ficheiro vazio ou sem dados.");
        const headers = rows[0];

        if (isWiseBudgetTemplate(headers)) {
          setImpInfo("Detetado template WiseBudget. A processar...");
          const maps = await getPremiumMaps();
          parsedItems = await parseWiseBudgetFile(rows, maps, headers);
        } else {
          if (format === 'xlsx') {
            throw new Error('Este XLSX não segue o template WiseBudget. Use o template ou exporte a folha como CSV.');
          }
          setImpInfo("A usar importador genérico...");
          parsedItems = await parseCSV(file);
        }
      }

      if (parsedItems.length) {
        setImpInfo("A verificar movimentos já registados...");
        await loadImportCategories();
        const nDup = await detectDuplicatesInDb(parsedItems);
        await renderReviewList();
        if (nDup) {
          await askDuplicateAction(parsedItems);
          await renderReviewList();
        }
      } else {
        await renderReviewList();
      }

      // Se sucesso e items > 0, info é atualizado no renderReviewList.
      // Se 0 items, renderReviewList lida com isso (ou parsePDF já deu warning).
    } catch (err) {
      console.error(err);
      setImpInfo("Erro ao processar: " + err.message);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Processar Ficheiro";
      }
    }
  });

  $("#imp-clear")?.addEventListener("click", () => {
    parsedItems = [];
    localStorage.removeItem("wb:import:draft");
    $("#imp-file").value = "";
    $("#imp-review-area").style.display = "none";
    $("#imp-info").textContent = "";
  });

  $("#imp-confirm")?.addEventListener("click", async () => {
    try {
      const accountId = $("#imp-account")?.value;
      if (!accountId) return alert("Selecione a conta destino.");
      const uid = await getUserId();

      const toImport = parsedItems.filter((i) => i.selected);
      if (!toImport.length) return alert("Nenhuma transação selecionada.");

      const nReplace = toImport.filter((i) => i._dup && i.dupAction === "replace").length;
      if (nReplace) {
        const ok = await Modal.confirm({
          title: "Substituir movimentos",
          message: `${nReplace === 1 ? "1 movimento já registado vai ser substituído" : `${nReplace} movimentos já registados vão ser substituídos`} pelos dados do extrato (data, valor, descrição, categoria e conta). Continuar?`,
          confirmText: "Substituir e importar",
          destruct: true,
        });
        if (!ok) return;
      }

      const btn = $("#imp-confirm");
      btn.disabled = true;
      btn.textContent = "A guardar...";

      // Determine Type IDs (assuming standard IDs or map available)
      // If typeMap is not global, we might need to fetch it or use hardcoded common IDs if robust.
      // Usually `typeMap` is defined in settings.js scope or we fetch it.
      // Let's assume we can fetch or use existing logic.
      // If typeMap is missing, we fetch it now.
      let typeMapLocal = {};
      const { data: types } = await sb
        .from("transaction_types")
        .select("id,code");
      if (types) types.forEach((t) => (typeMapLocal[t.code] = t.id));

      const payload = toImport.map((item) => {
        if (item._isPremium) {
          // Já temos o payload quase pronto
          return {
            user_id: uid,
            account_id: item.account_id || accountId,
            type_id: item.type_id,
            amount: Math.abs(item.amount),
            date: item.date,
            description: item.description,
            category_id: item.category_id,
            currency: "EUR",
            expense_nature: item.expense_nature,
            regularity_id: item.regularity_id,
            payment_method_id: item.payment_method_id,
            status_id: item.status_id,
            location: item.location,
            notes: item.notes,
          };
        }

        const catObj = item.category_id ? catById.get(item.category_id) : null;
        const catKind = catObj?.kind || null;

        const isExpense = item.amount < 0;

        // Se veio de uma regra especial (ex: PoupeUp), isso manda.
        let typeCode =
          item.forceType ||
          (catKind === "savings"
            ? "SAVINGS"
            : catKind === "income"
              ? "INCOME"
              : catKind === "expense"
                ? "EXPENSE"
                : item.amount < 0
                  ? "EXPENSE"
                  : "INCOME");

        // Use the one from the item (wizard choice) or fallback to resolve
        const expNature =
          typeCode === "EXPENSE"
            ? item.expense_nature ||
              resolveExpenseNature(catObj, item.description)
            : null;

        const amount = Math.abs(Number(item.amount) || 0);

        return {
          user_id: uid,
          account_id: accountId,
          type_id: typeMapLocal[typeCode],
          amount: amount,
          date: item.date,
          description: item.description,
          category_id: item.category_id || null,
          currency: "EUR",
          expense_nature: expNature,
        };
      });

      // Separa os novos (insert) dos duplicados a substituir (update do
      // registo existente — mantém o id, por isso não parte ligações).
      const inserts = [];
      const updates = [];
      payload.forEach((row, i) => {
        if (!row || !(row.amount > 0)) return;
        const item = toImport[i];
        if (item._dup?.id && item.dupAction === "replace") {
          // user_id fica como está: num agregado partilhado o registo pode
          // ser de outro membro.
          const { user_id, ...fields } = row;
          updates.push({ id: item._dup.id, fields });
        } else {
          inserts.push(row);
        }
      });

      if (inserts.length + updates.length === 0) {
        throw new Error("Nenhum movimento válido (valor > 0) para importar.");
      }

      if (inserts.length) {
        const { error } = await sb.from("transactions").insert(inserts);
        if (error) throw error;
      }

      let replaced = 0;
      const failed = [];
      for (const u of updates) {
        const { error } = await sb.from("transactions").update(u.fields).eq("id", u.id);
        if (error) failed.push(error.message);
        else replaced++;
      }

      // Novas classificações passam a contar já na próxima importação.
      learnedIndex = null;

      const msg = [`${inserts.length} movimentos importados`];
      if (replaced) msg.push(`${replaced} substituídos`);
      if (failed.length) {
        alert(`${msg.join(", ")}. Falharam ${failed.length} substituições: ${failed[0]}`);
      } else {
        alert(`Sucesso! ${msg.join(", ")}.`);
      }
      parsedItems = [];
      localStorage.removeItem("wb:import:draft");
      $("#imp-review-area").style.display = "none";
      $("#imp-file").value = "";
      $("#imp-info").textContent = "";
    } catch (e) {
      console.error(e);
      alert("Erro ao gravar: " + e.message);
    } finally {
      const btn = $("#imp-confirm");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Confirmar Importação";
      }
    }
  });

  // ================== NOTIFICAÇÕES ========================
  async function initNotificationUI() {
    const statusEl = $("#ntf-status");
    const toggleBtn = $("#btn-ntf-toggle");
    const prefsArea = $("#ntf-preferences");
    const sec = $("#sec-notifications");

    const state = await NotificationManager.init();
    if (state.supported) {
      sec.style.display = "block";

      const isGranted = state.permission === "granted";

      // Se já tem permissão, vamos ver se tem subscrição ativa no browser
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();

      if (isGranted && sub) {
        if (statusEl) {
          statusEl.textContent = "Ativado";
          statusEl.style.color = "var(--green-600)";
        }
        if (toggleBtn) toggleBtn.textContent = "Desativar";
        if (prefsArea) {
          prefsArea.style.opacity = "1";
          prefsArea.style.pointerEvents = "auto";
        }

        // Carregar preferências salvas
        const prefs = await NotificationManager.getPreferences();
        if (prefs) {
          const checkUrgent = $("#ntf-urgent");
          if (checkUrgent) checkUrgent.checked = prefs.urgent !== false;
          const checkSmart = $("#ntf-smart");
          if (checkSmart) checkSmart.checked = prefs.smart !== false;
          const checkDigest = $("#ntf-digest");
          if (checkDigest) checkDigest.checked = prefs.digest !== false;
          
          const qStart = $("#ntf-quiet-start");
          if (qStart) qStart.value = prefs.quiet_start || "22:00";
          const qEnd = $("#ntf-quiet-end");
          if (qEnd) qEnd.value = prefs.quiet_end || "08:00";
        }
      } else {
        if (statusEl) {
          statusEl.textContent = "Desativado";
          statusEl.style.color = "var(--muted)";
        }
        if (toggleBtn) toggleBtn.textContent = "Ativar";
        if (prefsArea) {
          prefsArea.style.opacity = "0.6";
          prefsArea.style.pointerEvents = "none";
        }
      }
    }

    toggleBtn?.addEventListener("click", async () => {
      const isSubscribed = toggleBtn.textContent === "Desativar";

      if (isSubscribed) {
        if (!confirm("Deseja desativar as notificações neste dispositivo?"))
          return;
        const ok = await NotificationManager.unsubscribe();
        if (ok) initNotificationUI();
      } else {
        const granted = await NotificationManager.requestPermission();
        if (granted) {
          const ok = await NotificationManager.subscribe();
          if (ok) {
            alert("Notificações ativadas com sucesso!");
            initNotificationUI();
          } else {
            alert("Erro ao subscrever notificações. Verifique a internet.");
          }
        } else {
          alert("Permissão de notificações negada pelo browser.");
        }
      }
    });

    const testBtn = $("#btn-ntf-test");
    if (state.permission === "granted") {
      testBtn.style.display = "inline-block";
    }
    testBtn?.addEventListener("click", async () => {
      Toast.info("A tentar enviar notificação de teste...");
      if (window.Notification && Notification.permission === "granted") {
        try {
          const reg = await navigator.serviceWorker.ready;
          await reg.showNotification("WiseBudget", {
            body: "Notificação de teste ✅\nA infraestrutura está pronta!",
            icon: "./icon-192.png",
            badge: "./icon-192.png",
            vibrate: [200, 100, 200],
          });
          Toast.success("Pedido de notificação enviado!");
        } catch (err) {
          console.error("Erro ao mostrar notificação:", err);
          Toast.error("Erro ao mostrar notificação no telemóvel.");
        }
      } else {
        Toast.error("Permissão de notificações não concedida.");
      }
    });

    // Mostrar versão no fundo para debug
    const footer = $(".settings-footer") || outlet;
    if (footer && !$("#debug-version")) {
      const vDiv = document.createElement("div");
      vDiv.id = "debug-version";
      vDiv.style =
        "text-align:center; font-size:10px; color:#94a3b8; margin-top:20px; opacity:0.6";
      vDiv.textContent = `App Version: ${window.APP_VERSION || "unknown"}`;
      footer.appendChild(vDiv);
    }

    // Delegar salvaguarda de preferências
    const savePrefs = async () => {
      const patch = {
        urgent: $("#ntf-urgent")?.checked ?? true,
        smart: $("#ntf-smart")?.checked ?? true,
        digest: $("#ntf-digest")?.checked ?? true,
        quiet_start: $("#ntf-quiet-start")?.value ?? "22:00",
        quiet_end: $("#ntf-quiet-end")?.value ?? "08:00",
      };
      await NotificationManager.setPreferences(patch);
    };

    [
      "ntf-urgent",
      "ntf-smart",
      "ntf-digest",
      "ntf-quiet-start",
      "ntf-quiet-end",
    ].forEach((id) => {
      $("#" + id)?.addEventListener("change", savePrefs);
    });
  }

  // Init
  loadAccounts();
  initNotificationUI();
  
  // Restore draft if exists
  loadImportDraft();

  // Privacy Toggle
  const savedPrivacy = localStorage.getItem("wb:settings:privacy") === "true";
  const togglePrivacy = document.getElementById("toggle-privacy");
  if (togglePrivacy) {
    togglePrivacy.checked = savedPrivacy;
    togglePrivacy.onchange = () => {
      localStorage.setItem("wb:settings:privacy", togglePrivacy.checked);
      location.reload();
    };
  }

  // Daily Report Toggle
  const savedReport =
    localStorage.getItem("wb:settings:dailyReport") !== "false"; // Default true
  const toggleReport = document.getElementById("toggle-daily-report");
  if (toggleReport) {
    toggleReport.checked = savedReport;
    toggleReport.onchange = () => {
      localStorage.setItem("wb:settings:dailyReport", toggleReport.checked);
    };
  }

  document
    .querySelector("#imp-export-template")
    ?.addEventListener("click", () => exportImportTemplate());

  // ================== RELATÓRIOS ========================
  const overlay = $("#report-overlay");
  const closeBtn = $("#rpt-close");
  let _lastFocus = null;

  // trava alturas dos canvases para evitar “crescimento infinito”
  function lockCanvas(el, h) {
    if (!el) return;
    const px = String(h) + "px";
    el.setAttribute("height", h);
    el.style.height = px;
    el.style.maxHeight = px;
    el.style.minHeight = px;
    el.style.display = "block";
  }
  function fixCanvasHeights() {
    lockCanvas($("#rpt-cat-pie"), 240);
    lockCanvas($("#rpt-fixed-donut"), 240);
    lockCanvas($("#rpt-series"), 260);
    lockCanvas($("#rpt-regularity"), 250);
  }

    function openReport() {
      if (!overlay) return;
      _lastFocus = document.activeElement;
      overlay.classList.remove("hidden");
      overlay.removeAttribute("aria-hidden");
      document.body.style.overflow = "hidden";
      overlay.focus();
  
      // sincroniza filtros de fora -> dentro
      const type = $("#rpt-type")?.value || "monthly";
      $("#rpt-type-inside").value = type;
      $("#rpt-month-inside").value = $("#rpt-month")?.value || "";
      $("#rpt-from-inside").value = $("#rpt-from")?.value || "";
      $("#rpt-to-inside").value = $("#rpt-to")?.value || "";
      $("#rpt-year-inside").value = $("#rpt-year")?.value || "";
      toggleReportInputsInside();
    }
    // Expõe globalmente para o WiseChat
    window.openReportModal = openReport;

    if (window.__pendingReportOpen) {
      delete window.__pendingReportOpen;
      setTimeout(openReport, 300);
    }
  function closeReport() {
    if (!overlay) return;
    overlay.classList.add("hidden");
    overlay.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
    destroyCharts();
    if (_lastFocus?.focus) _lastFocus.focus();
  }
  closeBtn?.addEventListener("click", closeReport);
  overlay?.addEventListener("click", (e) => {
    if (e.target === overlay) closeReport();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && overlay && !overlay.classList.contains("hidden"))
      closeReport();
  });

  // alterna inputs (fora)
   function toggleReportInputs() {
     const t = $("#rpt-type")?.value || "monthly";
     $("#rpt-month-wrap")?.classList.toggle("hidden", t !== "monthly");
     $("#rpt-range-wrap")?.classList.toggle("hidden", t !== "range");
     $("#rpt-range2-wrap")?.classList.toggle("hidden", t !== "range");
     $("#rpt-year-wrap")?.classList.toggle("hidden", t !== "yearly");

     if (t === "range") {
       if (!$("#rpt-from").value) {
         const d = new Date();
         d.setDate(1);
         $("#rpt-from").value = ymd(d);
       }
       if (!$("#rpt-to").value) {
         $("#rpt-to").value = ymd(new Date());
       }
     }
   }
  // alterna inputs (dentro do modal)
   function toggleReportInputsInside() {
     const t = $("#rpt-type-inside")?.value || "monthly";
     $("#rpt-month-inside-wrap")?.classList.toggle("hidden", t !== "monthly");
     $("#rpt-from-inside-wrap")?.classList.toggle("hidden", t !== "range");
     $("#rpt-to-inside-wrap")?.classList.toggle("hidden", t !== "range");
     $("#rpt-year-inside-wrap")?.classList.toggle("hidden", t !== "yearly");

     if (t === "range") {
       if (!$("#rpt-from-inside").value) {
         const d = new Date();
         d.setDate(1);
         $("#rpt-from-inside").value = ymd(d);
       }
       if (!$("#rpt-to-inside").value) {
         $("#rpt-to-inside").value = ymd(new Date());
       }
     }
   }
  $("#rpt-type")?.addEventListener("change", toggleReportInputs);
  toggleReportInputs();

  // abrir & construir
  $("#btn-report-open")?.addEventListener("click", async () => {
    try {
      await preflight();
    } catch (e) {
      return alert(e.message || "Sem ligação/sessão.");
    }
    await ensureChartStack();
    openReport();
    await new Promise((r) => requestAnimationFrame(r));
    await buildReport();
  });

  // reatividade: fora
  ["#rpt-month", "#rpt-from", "#rpt-to", "#rpt-year"].forEach((sel) => {
    $(sel)?.addEventListener("change", () => {
      if (!overlay?.classList.contains("hidden"))
        syncInsideFromOutsideAndBuild();
    });
  });
  // reatividade: dentro
  $("#rpt-type-inside")?.addEventListener("change", () => {
    toggleReportInputsInside();
    syncOutsideFromInsideAndBuild();
  });
[
    "#rpt-month-inside",
    "#rpt-from-inside",
    "#rpt-to-inside",
    "#rpt-year-inside",
  ].forEach((sel) => {
    $(sel)?.addEventListener("change", syncOutsideFromInsideAndBuild);
    $(sel)?.addEventListener("input", syncOutsideFromInsideAndBuild);
  });
  $("#rpt-refresh-inside")?.addEventListener("click", syncOutsideFromInsideAndBuild);

  // AI Logic
  const AI_KEY_STORAGE = "wb:gemini-api-key";
  // Carregar chave se existir
  const savedKey = localStorage.getItem(AI_KEY_STORAGE);
  if (savedKey && $("#set-ai-key")) {
    $("#set-ai-key").value = savedKey;
  }

  // Tentar carregar da cloud (Supabase) para redundância
  (async () => {
    try {
      const {
        data: { user },
      } = await sb.auth.getUser();
      const cloudKey = user?.user_metadata?.gemini_api_key;
      if (cloudKey && !savedKey && $("#set-ai-key")) {
        $("#set-ai-key").value = cloudKey;
        localStorage.setItem(AI_KEY_STORAGE, cloudKey);
      }
    } catch (e) {}
  })();

  $("#btn-save-ai-key")?.addEventListener("click", async () => {
    const key = $("#set-ai-key").value.trim();
    if (key) {
      localStorage.setItem(AI_KEY_STORAGE, key);
      // Salvar na cloud também
      try {
        await sb.auth.updateUser({ data: { gemini_api_key: key } });
      } catch (e) {}
      Toast.success("Chave de API guardada com sucesso!");
    } else {
      localStorage.removeItem(AI_KEY_STORAGE);
      try {
        await sb.auth.updateUser({ data: { gemini_api_key: null } });
      } catch (e) {}
      Toast.info("Chave de API removida.");
    }
  });

  $("#btn-generate-ai")?.addEventListener("click", generateAIAnalysis);

  let _aiAnalysisText = ""; // Armazena a última análise para o PDF
  let _catLegendPDF = [];
  let _fixLegendPDF = [];
  let _monthlyPDF = [];
  let _incomeCatPDF = [];
  let _expenseCatPDF = [];
  let _regularityAggPDF = [];
  let _strategyPDF = null;
  let _objectivesPDF = [];

  function syncInsideFromOutsideAndBuild() {
    $("#rpt-type-inside").value = $("#rpt-type").value;
    $("#rpt-month-inside").value = $("#rpt-month").value;
    $("#rpt-from-inside").value = $("#rpt-from").value;
    $("#rpt-to-inside").value = $("#rpt-to").value;
    $("#rpt-year-inside").value = $("#rpt-year").value;
    toggleReportInputsInside();
    buildReport();
  }
  function syncOutsideFromInsideAndBuild() {
    $("#rpt-type").value = $("#rpt-type-inside").value;
    $("#rpt-month").value = $("#rpt-month-inside").value;
    $("#rpt-from").value = $("#rpt-from-inside").value;
    $("#rpt-to").value = $("#rpt-to-inside").value;
    $("#rpt-year").value = $("#rpt-year-inside").value;
    toggleReportInputs();
    buildReport();
  }

  let _rptCat = null,
    _rptFix = null,
    _rptSeries = null,
    _rptTopExp = null,
    _rptEffort = null,
    _rptSavRate = null,
    _rptReg = null;

  _catLegendPDF = [];
  _fixLegendPDF = [];
  _monthlyPDF = [];
  _incomeCatPDF = [];
  _expenseCatPDF = [];
  _regularityAggPDF = [];

  function destroyCharts() {
    try {
      _rptCat?.destroy();
      _rptFix?.destroy();
      _rptSeries?.destroy();
      _rptTopExp?.destroy();
      _rptEffort?.destroy();
      _rptSavRate?.destroy();
      _rptReg?.destroy();
    } catch {}
    _rptCat =
      _rptFix =
      _rptSeries =
      _rptTopExp =
      _rptEffort =
      _rptSavRate =
      _rptReg =
        null;
    _catLegendPDF = [];
    _fixLegendPDF = [];
    _monthlyPDF = [];
    _incomeCatPDF = [];
    _expenseCatPDF = [];
    _regularityAggPDF = [];
  }
  function makeChart(canvasEl, config) {
    const el =
      typeof canvasEl === "string"
        ? document.querySelector(canvasEl)
        : canvasEl;
    if (!el) return null;
    const prev = Chart.getChart(el);
    if (prev) prev.destroy();
    return new Chart(el, config);
  }
  function fmtPct(n) {
    return (Number(n || 0) * 100).toFixed(1) + "%";
  }

  async function buildReport(preserveAI = false) {
    if (buildReport._busy) return;
    buildReport._busy = true;
    try {
      const uid = await getUserId();
      const refreshBtn = $("#rpt-refresh-inside");
      const spinIcon = refreshBtn?.querySelector(".material-symbols-outlined");
      if (refreshBtn) refreshBtn.style.opacity = "0.5";
      if (spinIcon) spinIcon.classList.add("rpt-spinning");

      destroyCharts();
      if (!preserveAI) {
        _aiAnalysisText = ""; // Limpa análise anterior
        if ($("#rpt-ai-content")) {
          $("#rpt-ai-content").innerHTML = `<p class="muted" style="font-size: 13px;">Gere uma análise detalhada e recomendações personalizadas com base nos seus dados financeiros.</p>`;
        }
      }
      fixCanvasHeights();
      $("#rpt-cat-legend") && ($("#rpt-cat-legend").innerHTML = "");
      $("#rpt-fv-legend") && ($("#rpt-fv-legend").innerHTML = "");

      // período
      const selType = $("#rpt-type")?.value || "monthly";
      let from, to, label;
      if (selType === "monthly") {
        const m =
          $("#rpt-month")?.value || new Date().toISOString().slice(0, 7);
        const [y, mm] = m.split("-").map(Number);
        from = ymd(new Date(y, mm - 1, 1));
        to = ymd(new Date(y, mm, 1));
        label = m;
      } else if (selType === "range") {
        const a = $("#rpt-from")?.value || ymd(new Date());
        const b = $("#rpt-to")?.value || a;
        from = a;
        // Para incluir o dia de fim no .lt(to), somamos 1 dia
        const [yb, mb, db] = b.split("-").map(Number);
        const d = new Date(yb, mb - 1, db);
        d.setDate(d.getDate() + 1);
        to = ymd(d);
        label = `${a} → ${b}`;
      } else {
        const y = Number($("#rpt-year")?.value || new Date().getFullYear());
        from = ymd(new Date(y, 0, 1));
        to = ymd(new Date(y + 1, 0, 1));
        label = String(y);
      }
      const titleEl = $("#rpt-title");
      if (titleEl) titleEl.textContent = `Relatório Financeiro — ${label}`;

      // tipos
      const [{ data: tInc }, { data: tExp }, { data: tSav }] =
        await Promise.all([
          sb
            .from("transaction_types")
            .select("id")
            .eq("code", "INCOME")
            .single(),
          sb
            .from("transaction_types")
            .select("id")
            .eq("code", "EXPENSE")
            .single(),
          sb
            .from("transaction_types")
            .select("id")
            .eq("code", "SAVINGS")
            .single(),
        ]);

      // dados
      let rows = [];
      let catMap = new Map(); // id -> {name, parent_id}

      try {
        // 1. Fetch categories for name resolution (Parent Name)
        const { data: allCats } = await sb
          .from("categories")
          .select("id,name,parent_id,kind");
        if (allCats) {
          allCats.forEach((c) => catMap.set(c.id, c));
        }

        // 2. Fetch Transactions (With Pagination Loop)
        const selCols =
          "date,amount,signed_amount,type_id,expense_nature,regularity_id,category_id";

        let fetchedRows = [];
        let page = 0;
        const size = 1000;
        while (true) {
          const { data, error } = await sb
            .from("transactions")
            .select(selCols)
            .gte("date", from)
            .lt("date", to)
            .range(page * size, (page + 1) * size - 1)
            .order("date", { ascending: true });

          if (error) throw error;
          if (!data || !data.length) break;
          fetchedRows = fetchedRows.concat(data);
          if (data.length < size) break;
          page++;
        }
        rows = fetchedRows;

        // 3. Fetch Strategy & Objectives for PDF
        const { data: strat } = await sb.from("user_settings").select("*").eq("user_id", uid).maybeSingle();
        _strategyPDF = strat;

        if (strat) {
          const { data: objs } = await sb.from("objectives").select("*").eq("is_active", true);
          if (objs) {
            // Calculate progress for each objective
            const SAVINGS_TYPE = await sb.from("transaction_types").select("id").eq("code", "SAVINGS").single();
            const EXPENSE_TYPE = await sb.from("transaction_types").select("id").eq("code", "EXPENSE").single();
            
            for (const o of objs) {
              if (o.type === "budget_cap") {
                const isYearly = Number(o.target_amount) > 0 && !Number(o.monthly_cap);
                const target = isYearly ? Number(o.target_amount) : Number(o.monthly_cap);
                let spent = 0;

                // Objetivos "budget_cap" ligados a uma categoria de poupança (ex.:
                // Investimento Mensal, Margem Livre) medem transferências SAVINGS,
                // não despesas — como em Metas.js / computeSpentForGoal.
                const isSavingsCategory = o.category_id && catMap.get(o.category_id)?.kind === "savings";
                const trackedTypeId = isSavingsCategory ? SAVINGS_TYPE.data.id : EXPENSE_TYPE.data.id;

                if (isYearly) {
                  const yearStart = `${new Date().getFullYear()}-01-01`;
                  const yearEnd = `${new Date().getFullYear()}-12-31`;
                  let q = sb.from("transactions").select("amount")
                    .eq("type_id", trackedTypeId)
                    .gte("date", yearStart)
                    .lte("date", yearEnd);

                  if (o.category_id) q = q.eq("category_id", o.category_id);

                  const { data: yearTxs } = await q;
                  spent = (yearTxs || []).reduce((a, b) => a + Math.abs(Number(b.amount || 0)), 0);
                } else {
                  // Metas Mensais usam os dados já carregados para o período do relatório
                  const filterRows = rows.filter(r => r.type_id === trackedTypeId && (!o.category_id || r.category_id === o.category_id));
                  spent = filterRows.reduce((a, b) => a + Math.abs(Number(b.amount || 0)), 0);
                }
                o._current = spent;
                o._target = target;
                o._isSavingsCategory = isSavingsCategory;
              } else {
                // Savings Goal: Preferir valor manual se existir (> 0), caso contrário calcular acumulado histórico
                const manual = Number(o.current_amount || 0);
                if (manual > 0) {
                  o._current = manual;
                } else {
                  const start = o.start_from ? String(o.start_from).slice(0, 10) : "1970-01-01";
                  const end = o.due_date || ymd(new Date());
                  
                  let q = sb.from("transactions").select("amount")
                    .eq("type_id", SAVINGS_TYPE.data.id)
                    .gte("date", start)
                    .lte("date", end);

                  if (o.category_id) q = q.eq("category_id", o.category_id);
                  
                  const { data: totalSaved } = await q;
                  o._current = (totalSaved || []).reduce((a, b) => a + Math.abs(Number(b.amount || 0)), 0);
                }
                o._target = o.target_amount || 0;
              }
            }
            _objectivesPDF = objs;
          }
        }
      } catch (e) {
        console.error(e);
        rows = [];
      }

      const incRows = rows.filter((r) => r.type_id === tInc.id);
      const expRows = rows.filter((r) => r.type_id === tExp.id);
      const savRows = rows.filter((r) => r.type_id === tSav.id);

      const income = sum(incRows.map((x) => x.amount));
      const expense = sum(expRows.map((x) => x.amount));
      const savings = sum(savRows.map((x) => x.amount));
      const balance =
        rows.length && "signed_amount" in rows[0]
          ? sum(rows.map((x) => x.signed_amount))
          : income - expense - savings;

      $("#rpt-kpi-income") &&
        ($("#rpt-kpi-income").textContent = money(income));
      $("#rpt-kpi-expense") &&
        ($("#rpt-kpi-expense").textContent = money(expense));
      $("#rpt-kpi-savings") &&
        ($("#rpt-kpi-savings").textContent = money(savings));
      $("#rpt-kpi-balance") &&
        ($("#rpt-kpi-balance").textContent = money(balance));

      // ===== 1) Despesas por categoria (pizza) =====
      await ensureChartStack();
      const byCatExp = new Map();
      expRows.forEach((x) => {
        const cat = x.category_id ? catMap.get(x.category_id) : null;
        const name = cat?.name || "Sem categoria";
        byCatExp.set(name, (byCatExp.get(name) || 0) + Number(x.amount || 0));
      });
      const catEntries = [...byCatExp.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12);
      const catLabels = catEntries.map(([k]) => k);
      const catValues = catEntries.map(([, v]) => v);
      const catTotal = catValues.reduce((a, b) => a + b, 0);

      _rptCat = makeChart($("#rpt-cat-pie"), {
        type: "pie",
        data: {
          labels: catLabels,
          datasets: [
            { data: catValues, backgroundColor: palette(catValues.length) },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: true, // <- true
          aspectRatio: 1, // <- 1:1
          animation: false,
          plugins: {
            legend: { display: false },
            datalabels:
              catTotal > 0
                ? {
                    color: "#0f172a",
                    backgroundColor: "rgba(255,255,255,.85)",
                    borderRadius: 4,
                    padding: 4,
                    formatter: (v) =>
                      `${money(v)} (${((v / catTotal) * 100).toFixed(1)}%)`,
                    display: (ctx) =>
                      (ctx.dataset.data[ctx.dataIndex] || 0) >= catTotal * 0.06,
                  }
                : { display: false },
          },
        },
      });
      const catColors = _rptCat?.data?.datasets?.[0]?.backgroundColor || [];
      _catLegendPDF = catLabels.map((lab, i) => ({
        label: lab,
        value: catValues[i],
        pct: catTotal ? catValues[i] / catTotal : 0,
        color: catColors[i] || "#64748b",
      }));
      if ($("#rpt-cat-legend")) {
        $("#rpt-cat-legend").innerHTML = legendHTML(_catLegendPDF);
      }

      // ===== 2) Fixas vs Variáveis (donut) =====
      const isFixed = (x) =>
        x.expense_nature === "fixed" ||
        (!x.expense_nature && x.category?.nature === "fixed");
      const fixedAmt = sum(expRows.filter(isFixed).map((x) => x.amount));
      const variableAmt = sum(
        expRows.filter((x) => !isFixed(x)).map((x) => x.amount),
      );
      const totFV = fixedAmt + variableAmt;

      _rptFix = makeChart($("#rpt-fixed-donut"), {
        type: "doughnut",
        data: {
          labels: ["Fixas", "Variáveis"],
          datasets: [
            {
              data: [fixedAmt, variableAmt],
              backgroundColor: ["#216354", "#9a9a96"],
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: true, // <- true
          aspectRatio: 1, // <- 1:1
          animation: false,
          plugins: {
            legend: { display: false },
            datalabels:
              totFV > 0 ? { formatter: (v) => money(v) } : { display: false },
          },
        },
      });
      _fixLegendPDF = [
        {
          label: "Fixas",
          value: fixedAmt,
          pct: totFV ? fixedAmt / totFV : 0,
          color: "#216354",
        },
        {
          label: "Variáveis",
          value: variableAmt,
          pct: totFV ? variableAmt / totFV : 0,
          color: "#9a9a96",
        },
      ];
      if ($("#rpt-fv-legend")) {
        $("#rpt-fv-legend").innerHTML = legendHTML(_fixLegendPDF);
      }

      // ===== 3) Séries mensais + liquidez (cashflow acumulado) =====
      const months = {};
      (rows || []).forEach((r) => {
        const m = String(r.date).slice(0, 7);
        months[m] ||= { inc: 0, exp: 0, sav: 0, net: 0, fixed: 0 };
        if (r.type_id === tInc.id) {
          months[m].inc += +r.amount;
          months[m].net += +r.amount;
        }
        if (r.type_id === tExp.id) {
          months[m].exp += +r.amount;
          months[m].net -= +r.amount;
          if (isFixed(r)) months[m].fixed += +r.amount;
        }
        if (r.type_id === tSav.id) {
          months[m].sav += +r.amount;
          months[m].net -= +r.amount;
        }
      });
      const mlabels = Object.keys(months).sort();
      let running = 0;
      const liquidity = mlabels.map((k) => (running += months[k].net));

      _rptSeries = makeChart($("#rpt-series"), {
        type: "bar",
        data: {
          labels: mlabels,
          datasets: [
            { label: "Receitas", data: mlabels.map((k) => months[k].inc) },
            { label: "Despesas", data: mlabels.map((k) => months[k].exp) },
            { label: "Poupanças", data: mlabels.map((k) => months[k].sav) },
            {
              label: "Liquidez (acum.)",
              type: "line",
              data: liquidity,
              tension: 0.25,
              borderWidth: 2,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          plugins: {
            legend: { position: "top" },
            datalabels: { display: false },
          },
          scales: { y: { beginAtZero: true } },
        },
      });

      // ===== 4) Tabelas: por categoria (Hierárquica Robust) =====
      const buildHierarchy = (txRows) => {
        const parents = new Map(); // Name -> Total

        for (const r of txRows) {
          const cid = r.category_id;
          const cat = catMap.get(cid);
          const val = Number(r.amount || 0);

          let pName = "Sem categoria";

          if (cat) {
            if (cat.parent_id) {
              const p = catMap.get(cat.parent_id);
              // Fallback: If parent missing, use Child Name.
              // If parent exists, use Parent Name (grouping by Parent).
              pName = p ? p.name : cat.name;
            } else {
              pName = cat.name;
            }
          }

          parents.set(pName, (parents.get(pName) || 0) + val);
        }

        return [...parents.entries()].sort((a, b) => b[1] - a[1]);
      };

      const incCat = buildHierarchy(incRows);
      const expCat = buildHierarchy(expRows);
      const incTot = incCat.reduce((a, [, v]) => a + v, 0);
      const expTot = expCat.reduce((a, [, v]) => a + v, 0);

      _incomeCatPDF = incCat.map(([label, value]) => ({ label, value }));
      _expenseCatPDF = expCat.map(([label, value]) => ({ label, value }));

      const renderTable = (el, cols, rows, footer = null) => {
        if (!el) return;
        const th = `<thead><tr>${cols
          .map((c) => `<th>${c.header}</th>`)
          .join("")}</tr></thead>`;
        const tb = `<tbody>${rows
          .map(
            (r) =>
              `<tr>${cols.map((c) => `<td>${c.cell(r)}</td>`).join("")}</tr>`,
          )
          .join("")}</tbody>`;
        const tf = footer
          ? `<tfoot><tr>${cols
              .map((c, i) => `<td>${footer[i] || ""}</td>`)
              .join("")}</tr></tfoot>`
          : "";
        el.innerHTML = th + tb + tf;
      };

      renderTable(
        $("#tbl-income-cat"),
        [
          { header: "Categoria", cell: (r) => r[0] },
          { header: "Total", cell: (r) => money(r[1]) },
          { header: "%", cell: (r) => fmtPct(r[1] / (incTot || 1)) },
        ],
        incCat,
        ["Total", money(incTot), "100%"],
      );

      renderTable(
        $("#tbl-expense-cat"),
        [
          { header: "Categoria", cell: (r) => r[0] },
          { header: "Total", cell: (r) => money(r[1]) },
          { header: "%", cell: (r) => fmtPct(r[1] / (expTot || 1)) },
        ],
        expCat,
        ["Total", money(expTot), "100%"],
      );

      running = 0;
      const monthlyRows = mlabels.map((m) => {
        const inc = months[m].inc,
          exp = months[m].exp,
          sav = months[m].sav;
        const net = months[m].net;
        running += net;
        return { m, inc, exp, sav, net, liq: running };
      });
      _monthlyPDF = monthlyRows;
      renderTable(
        $("#tbl-monthly"),
        [
          { header: "Mês", cell: (r) => r.m },
          { header: "Receitas", cell: (r) => money(r.inc) },
          { header: "Despesas", cell: (r) => money(r.exp) },
          { header: "Poupanças", cell: (r) => money(r.sav) },
          { header: "Saldo", cell: (r) => money(r.net) },
          { header: "Liquidez", cell: (r) => money(r.liq) },
        ],
        monthlyRows,
      );

      // ===== 5) Despesas por regularidade (BARRAS - ORIGINAL MELHORADO) =====
      const regAgg = new Map(); 
      expRows.forEach((r) => {
        const lab = REG_LABEL_BY_ID.get(r.regularity_id) || "Sem regularidade";
        regAgg.set(lab, (regAgg.get(lab) || 0) + Math.abs(Number(r.amount || 0)));
      });
      const regSorted = [...regAgg.entries()].sort((a, b) => b[1] - a[1]);
      const regLabels = regSorted.map(([k]) => k);
      const regValues = regSorted.map(([, v]) => v);
      const regTotal = regValues.reduce((a, b) => a + b, 0);

      _regularityAggPDF = regSorted.map(([label, value]) => ({ label, value }));

      _rptReg = makeChart($("#rpt-regularity"), {
        type: "bar",
        data: {
          labels: regLabels,
          datasets: [
            {
              label: "Despesas por regularidade",
              data: regValues,
              backgroundColor: palette(regValues.length),
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          plugins: {
            legend: { display: false },
            datalabels: {
                display: true,
                anchor: 'end',
                align: 'top',
                font: { weight: 'bold', size: 10 },
                formatter: (v) => v > 0 ? v.toFixed(1) + '€' : ''
            }
          },
          scales: { 
              y: { 
                  beginAtZero: true,
                  ticks: { callback: (v) => money(v) }
              } 
          },
        },
      });

      const regColors = _rptReg?.data?.datasets?.[0]?.backgroundColor || [];
      const regLegend = regLabels.map((lab, i) => ({
        label: lab,
        value: regValues[i],
        pct: regTotal ? regValues[i] / regTotal : 0,
        color: regColors[i] || "#64748b",
      }));
      if ($("#rpt-reg-legend")) {
        $("#rpt-reg-legend").innerHTML = legendHTML(regLegend);
      }

      // ===== 6) Top 6 despesas (barras horizontais) =====
      const top6 = expCat.slice(0, 6);
      _rptTopExp = makeChart($("#rpt-top-exp"), {
        type: "bar",
        data: {
          labels: top6.map(([k]) => k),
          datasets: [
            {
              label: "Despesas",
              data: top6.map(([, v]) => v),
              backgroundColor: "#3f3f42",
            },
          ],
        },
        options: {
          indexAxis: "y",
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          plugins: {
            legend: { display: false },
            datalabels: { display: false },
          },
          scales: { x: { beginAtZero: true } },
        },
      });

      // ===== 7) Linhas: esforço e taxa de poupança =====
      // ===== 7) Linhas: esforço (Fixa vs Total) e taxa de poupança =====
      const effFixed = mlabels.map((m) => {
        const inc = months[m].inc || 0;
        const fix = months[m].fixed || 0;
        return inc ? (fix / inc) * 100 : 0;
      });
      const effTotal = mlabels.map((m) => {
        const inc = months[m].inc || 0;
        const ex = months[m].exp || 0;
        const sv = months[m].sav || 0;
        // Total effort = (Desired + Savings) / Income ? No, user said: (Expense + Savings) / Income
        // "effort_total = (expense + savings) / income * 100"
        return inc ? ((ex + sv) / inc) * 100 : 0;
      });

      const savRate = mlabels.map((m) => {
        const inc = months[m].inc || 0;
        const sv = months[m].sav || 0;
        return inc ? (sv / inc) * 100 : 0;
      });

      _rptEffort = makeChart($("#rpt-effort"), {
        type: "line",
        data: {
          labels: mlabels,
          datasets: [
            {
              label: "Esforço Fixo",
              data: effFixed,
              borderColor: "#216354",
              backgroundColor: "#216354",
              borderWidth: 2,
              tension: 0.25,
            },
            {
              label: "Esforço Total",
              data: effTotal,
              borderColor: "#9a9a96",
              backgroundColor: "#9a9a96",
              borderWidth: 2,
              tension: 0.25,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          plugins: {
            legend: { position: "top" },
            tooltip: {
              callbacks: {
                label: (c) => `${c.dataset.label}: ${c.formattedValue}%`,
              },
            },
            datalabels: { display: false },
          },
          scales: { y: { beginAtZero: true } },
        },
      });
      _rptSavRate = makeChart($("#rpt-savings-rate"), {
        type: "line",
        data: {
          labels: mlabels,
          datasets: [
            {
              label: "Poupança %",
              data: savRate,
              borderWidth: 2,
              tension: 0.25,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          plugins: {
            legend: { position: "top" },
            datalabels: { display: false },
          },
          scales: { y: { beginAtZero: true } },
        },
      });

      // ===== 8) Insights / Alertas =====
      // ===== 8) Insights / Alertas =====
      const effortFixedRate = income ? (fixedAmt / income) * 100 : 0;
      const effortTotalRate = income ? ((expense + savings) / income) * 100 : 0;
      const savRateTot = income ? (savings / income) * 100 : 0;
      const negMonths = monthlyRows.filter((r) => r.net < 0).length;
      const lastLiq = monthlyRows.at(-1)?.liq || 0;
      const insights = [];

      insights.push(
        `Esforço Fixo: <strong>${effortFixedRate.toFixed(1)}%</strong>` +
          (effortFixedRate > 50
            ? " <span style='color:#b3433a'>(crítico)</span>"
            : effortFixedRate > 35
              ? " <span style='color:color-mix(in srgb, #b3433a 55%, #18181b)'>(atenção)</span>"
              : " <span style='color:#216354'>(saudável)</span>"),
      );
      insights.push(
        `Esforço Total: <strong>${effortTotalRate.toFixed(1)}%</strong> (incl. poupança)`,
      );
      insights.push(
        `Taxa de poupança: <strong>${savRateTot.toFixed(
          1,
        )}%</strong> das receitas.`,
      );
      if (negMonths > 0)
        insights.push(
          `Alerta: <strong>${negMonths}</strong> mes(es) com saldo mensal negativo.`,
        );
      insights.push(
        `Liquidez no fim do período: <strong>${money(lastLiq)}</strong>.`,
      );

      $("#rpt-insights") &&
        ($("#rpt-insights").innerHTML = insights
          .map((x) => `<li>${x}</li>`)
          .join(""));
    } finally {
      const refreshBtn = $("#rpt-refresh-inside");
      const spinIcon = refreshBtn?.querySelector(".material-symbols-outlined");
      if (refreshBtn) refreshBtn.style.opacity = "1";
      if (spinIcon) {
        setTimeout(() => spinIcon.classList.remove("rpt-spinning"), 600);
      }
      buildReport._busy = false;
    }

    // resize final
    setTimeout(() => {
      try {
        _rptCat?.resize();
        _rptFix?.resize();
        _rptSeries?.resize();
        _rptTopExp?.resize();
        _rptEffort?.resize();
        _rptSavRate?.resize();
        _rptReg?.resize();
      } catch {}
    }, 0);
  }

  async function generateAIAnalysis() {
    const key = localStorage.getItem(AI_KEY_STORAGE);
    if (!key) {
      return Toast.error(
        "Configure a sua Gemini API Key nas definições primeiro.",
      );
    }

    const contentEl = $("#rpt-ai-content");
    if (!contentEl) return;

    contentEl.innerHTML = `
      <div class="rpt-ai-loader">
        <span class="material-symbols-outlined rotating" style="animation: spin 2s linear infinite;">sync</span>
        A processar dados com IA...
      </div>
      <style>@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }</style>
    `;

    try {
      // Preparar dados para o prompt
      const period = $("#rpt-title")?.textContent.split("—")[1]?.trim() || "";
      const income = $("#rpt-kpi-income")?.textContent || "0";
      const expense = $("#rpt-kpi-expense")?.textContent || "0";
      const savings = $("#rpt-kpi-savings")?.textContent || "0";
      const balance = $("#rpt-kpi-balance")?.textContent || "0";

      const categories = _catLegendPDF
        .map((c) => `- ${c.label}: ${money(c.value)} (${fmtPct(c.pct)})`)
        .join("\n");
      const nature = _fixLegendPDF
        .map((c) => `- ${c.label}: ${money(c.value)} (${fmtPct(c.pct)})`)
        .join("\n");
      const monthlySummary = _monthlyPDF
        .map(
          (m) =>
            `- ${m.m}: Inc: ${money(m.inc)}, Exp: ${money(m.exp)}, Sav: ${money(
              m.sav,
            )}, Net: ${money(m.net)}`,
        )
        .join("\n");

      const prompt = `
És um assistente financeiro pessoal de elite da WiseBudget. Analisa os dados financeiros do utilizador para o período de ${period} e fornece um comentário profissional, estruturado e acionável em Português de Portugal.

DADOS DO PERÍODO:
- Receitas: ${income}
- Despesas: ${expense}
- Poupança: ${savings}
- Saldo Final: ${balance}

DISTRIBUIÇÃO POR CATEGORIA (Top Despesas):
${categories}

NATUREZA DAS DESPESAS:
${nature}

EVOLUÇÃO MENSAL:
${monthlySummary}

ESTRUTURA DA RESPOSTA:
1. **Resumo Executivo**: Uma frase sobre a saúde financeira geral.
2. **Análise de Gastos**: Comenta as categorias dominantes e se a proporção de gastos fixos vs variáveis está equilibrada.
3. **Alertas e Oportunidades**: Identifica tendências perigosas ou áreas onde se pode poupar.
4. **Recomendação Estratégica**: Um conselho prático para o próximo período.

Sê direto, empático mas rigoroso. Usa negrito para destacar valores ou pontos importantes. Não uses introduções genéricas.
`.trim();

      const callGemini = async (modelName) => {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1/models/${modelName}:generateContent?key=${key}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
            }),
          },
        );
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error?.message || response.statusText);
        }
        return response.json();
      };

      let result;
      try {
        result = await callGemini("gemini-2.5-flash");
      } catch (err) {
        const msg = (err.message || "").toLowerCase();
        const isOverload = msg.includes("high demand") || 
                           msg.includes("overloaded") ||
                           msg.includes("service unavailable") ||
                           msg.includes("503");

        if (isOverload) {
          console.warn(`Modelo primário sobrecarregado (${msg}), a tentar Lite...`);
          try {
            result = await callGemini("gemini-2.5-flash-lite");
          } catch (err2) {
            console.warn("Lite também sobrecarregado, a tentar Pro...");
            result = await callGemini("gemini-2.5-pro");
          }
        } else {
          throw err;
        }
      }

      const text = result.candidates?.[0]?.content?.parts?.[0]?.text;

      if (!text) throw new Error("Resposta vazia da IA.");

      // Formatar Markdown básico para HTML (negritos e listas)
      _aiAnalysisText = text;
      contentEl.innerHTML = text
        .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
        .replace(/\* /g, "• ")
        .replace(/\n/g, "<br>");
    } catch (e) {
      console.error("AI Error:", e);
      contentEl.innerHTML = `<p style="color:var(--red-600); font-size:13px;">❌ Erro na análise: ${e.message}</p>`;
      Toast.error("Falha ao gerar análise IA.");
    }
  }

  // =================== Exportação PDF ===================
  $("#rpt-export")?.addEventListener("click", async () => {
    try {
      if (!buildReport._busy) await buildReport(true); // true para preservar a análise IA já gerada
    } catch {}
    const jsPDF = await getJsPDF();
    if (!jsPDF) return alert("Falhou a carregar o gerador de PDF.");

    const fullTitle = ($("#rpt-title")?.textContent || "Relatório Financeiro").trim();
    const [baseTitle, periodLabel] = fullTitle.includes(" — ") 
      ? fullTitle.split(" — ") 
      : [fullTitle, ""];

    const REPORT_CFG = {
      title: baseTitle || "Relatório Financeiro",
      period: periodLabel || "",
      author: "Relatório WiseBudget",
      subject: "",
      creator: "WiseBudget®",
      filename: "wisebudget-relatorio.pdf",
      brandColor: "#065f46",
      aiAnalysis: _aiAnalysisText,
      headerGap: 12,
      logoSize: { w: 54, h: 54 },
      titleOffsetY: 12,
      logoOffsetY: -30,
    };

    const doc = new (await getJsPDF())({ unit: "pt", format: "a4" });
    const W = doc.internal.pageSize.getWidth();
    const H = doc.internal.pageSize.getHeight();
    const M = 40;
    let y = M;

    const FOOTER_SAFE = 44; 
    const CONTENT_BOTTOM = H - M - FOOTER_SAFE;

    doc.setProperties({
      title: fullTitle,
      subject: REPORT_CFG.subject,
      author: REPORT_CFG.author,
      creator: REPORT_CFG.creator,
      keywords: "finance, report, wisebudget",
    });

    // tenta obter logo do modal
    let logoDataUrl = null;
    try {
      const logoEl = document.getElementById("app-logo-img");
      if (logoEl?.src) {
        logoDataUrl = await toDataURL(logoEl.src);
      } else {
        logoDataUrl = await toDataURL("./wisebudget_bk_wt.png");
      }
    } catch {
      /* sem logo, segue */
    }

    const line = (x1, y1, x2, y2) => {
      doc.setDrawColor(230);
      doc.line(x1, y1, x2, y2);
    };

    const header = (title, period = "") => {
      const baseY = y;
      const creationDate = new Date().toLocaleString("pt-PT");

      // 1. Título e Logo
      if (logoDataUrl) {
        doc.addImage(
          logoDataUrl,
          "PNG",
          M,
          baseY + (REPORT_CFG.logoOffsetY || 0),
          REPORT_CFG.logoSize.w,
          REPORT_CFG.logoSize.h,
          undefined,
          "FAST",
        );
        doc.setFont("helvetica", "bold");
        doc.setFontSize(20);
        const titleY = baseY + (REPORT_CFG.titleOffsetY ?? 12);
        doc.text(title, M + REPORT_CFG.logoSize.w + 5, titleY);
      } else {
        doc.setFont("helvetica", "bold");
        doc.setFontSize(20);
        doc.text(title, M, baseY);
      }

      // 2. Bloco de Metadados (Data Criação, Produzido por, Período)
      // Descemos um pouco para não bater no título
      y = baseY + 45;
      
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(110);
      doc.text(`Data de criação: ${creationDate}`, M, y);
      doc.text(`Produzido por: Wisebudget.Report`, M, y + 11);
      
      // Período em destaque
      if (period) {
        doc.setFont("helvetica", "bold");
        doc.setTextColor(0);
        doc.setFontSize(10);
        doc.text(`Período: ${period}`, M, y + 26);
        y += 34;
      } else {
        y += 20;
      }

      // Linha separadora
      const lineY = y + 8;
      doc.setDrawColor(230);
      doc.line(M, lineY, W - M, lineY);

      y = lineY + 32; // Espaço antes dos KPIs
    };

    const footer = () => {
      const txt = "antonioappleton@gmail.com | WiseBudget®";
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(120);
      doc.text(txt, M, H - M + 12);
      doc.setTextColor(0);
    };

    const ensureSpace = (need) => {
      if (y + need <= CONTENT_BOTTOM) return;
      footer();
      doc.addPage();
      y = M;
      header(REPORT_CFG.title, REPORT_CFG.period);
    };

    // Cabeçalho Inicial
    header(REPORT_CFG.title, REPORT_CFG.period);

    // KPIs (4 colunas)
    const k = [
      ["Receitas", $("#rpt-kpi-income")?.textContent || "—"],
      ["Despesas", $("#rpt-kpi-expense")?.textContent || "—"],
      ["Poupanças", $("#rpt-kpi-savings")?.textContent || "—"],
      ["Saldo", $("#rpt-kpi-balance")?.textContent || "—"],
    ];
    const cellW = (W - 2 * M) / 4;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    k.forEach((kv, i) => {
      const x = M + i * cellW;
      doc.text(kv[0], x, y);
      doc.setFont("helvetica", "bold");
      doc.text(String(kv[1]), x, y + 14);
      doc.setFont("helvetica", "normal");
    });
    y += 34;

    // helper: desenhar canvas (versão robusta com maxH e auto-centro)
    const canvasToPage = (sel, x, y2, w, opts = {}) => {
      const c = document.querySelector(sel);
      if (!c) return y2;

      const ratio = c.height / c.width || 9 / 16;
      let drawW = w;
      let drawH = opts.fixedH ?? w * ratio;

      // clamp sem distorção: se for alto demais, reduz também a largura para manter aspect ratio
      if (opts.maxH && drawH > opts.maxH) {
        const scale = opts.maxH / drawH;
        drawH = opts.maxH;
        drawW = w * scale;
      }

      // centra se tiver sido reduzida a largura (pelo clamp)
      const xOffset = (w - drawW) / 2;

      const img = c.toDataURL("image/png", 1.0);
      doc.addImage(
        img,
        "PNG",
        x + xOffset,
        y2,
        drawW,
        drawH,
        undefined,
        "FAST",
      );
      return y2 + drawH;
    };

    const canvasHeightFor = (sel, w, maxH) => {
      const c = document.querySelector(sel);
      if (!c) return 0;
      const ratio = c.height / c.width || 9 / 16;
      let h = w * ratio;
      if (maxH && h > maxH) h = maxH;
      return h;
    };
    const drawLegend = (items, x, y2, maxW) => {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      const lh = 14;
      for (const it of items || []) {
        const color = it?.color || "#888";
        const pct = ((it?.pct || 0) * 100).toFixed(1);
        const label = it?.label || "—";
        const val = it?.value ?? 0;
        doc.setFillColor(color);
        doc.circle(x + 5, y2 + 5, 3, "F");
        doc.text(
          `${label} — € ${Number(val || 0).toLocaleString("pt-PT", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })} (${pct}%)`,
          x + 14,
          y2 + 9,
          { maxWidth: maxW - 14 },
        );
        y2 += lh;
      }
      return y2;
    };

    // === LINHA 1: Pizza (Categoria) + Donut (Fixas) LADO A LADO ===
    const halfW = (W - 2 * M - 20) / 2;
    const HALF_MAX_H = 170;
    const LEG_LH = 14;
    const legendNeed = (arr) => (arr?.length ? arr.length * LEG_LH + 22 : 0);

    const needRow1 =
      14 +
      Math.max(
        canvasHeightFor("#rpt-cat-pie", halfW, HALF_MAX_H) +
          legendNeed(window._catLegendPDF || _catLegendPDF),
        canvasHeightFor("#rpt-fixed-donut", halfW, HALF_MAX_H) +
          legendNeed(window._fixLegendPDF || _fixLegendPDF),
      ) +
      24;

    ensureSpace(needRow1);
    const row1Y = y;

    // Coluna Esq: Categorias
    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.text("Despesas por categoria", M, row1Y);
    let yL = row1Y + 14;
    yL = canvasToPage("#rpt-cat-pie", M, yL, halfW, { maxH: HALF_MAX_H });
    yL += 8;
    yL = drawLegend(window._catLegendPDF || _catLegendPDF, M, yL, halfW);

    // Coluna Dir: Fixas vs Variáveis
    const xR = M + halfW + 20;
    doc.text("Fixas vs Variáveis", xR, row1Y);
    let yR = row1Y + 14;
    yR = canvasToPage("#rpt-fixed-donut", xR, yR, halfW, { maxH: HALF_MAX_H });
    yR += 8;
    yR = drawLegend(window._fixLegendPDF || _fixLegendPDF, xR, yR, halfW);

    y = Math.max(yL, yR) + 24;

    // Reutiizáveis para as linhas seguintes
    const fullW = W - 2 * M;
    const FULL_MAX_H = 240;
    const TITLE_H = 16;
    const BLOCK_GAP = 24;

    // === LINHA 2: Evolução Mensal ===
    const needSeries =
      TITLE_H + canvasHeightFor("#rpt-series", fullW, FULL_MAX_H) + BLOCK_GAP;
    ensureSpace(needSeries);
    doc.text("Evolução mensal", M, y);
    y += 12;
    y = canvasToPage("#rpt-series", M, y, fullW, { maxH: FULL_MAX_H }) + 24;

    // === LINHA 3: Top 6 ===
    const needTop =
      TITLE_H + canvasHeightFor("#rpt-top-exp", fullW, FULL_MAX_H) + BLOCK_GAP;
    ensureSpace(needTop);
    doc.text("Top 6 categorias de despesa", M, y);
    y += 12;
    y = canvasToPage("#rpt-top-exp", M, y, fullW, { maxH: FULL_MAX_H }) + 24;

    // === LINHA 4: Regularidade ===
    const needReg =
      TITLE_H +
      canvasHeightFor("#rpt-regularity", fullW, FULL_MAX_H) +
      BLOCK_GAP;
    ensureSpace(needReg);
    doc.text("Despesas por regularidade", M, y);
    y += 12;
    y = canvasToPage("#rpt-regularity", M, y, fullW, { maxH: FULL_MAX_H }) + 24;

    // === LINHA 5: Taxa de esforço ===
    const needEffort =
      TITLE_H + canvasHeightFor("#rpt-effort", fullW, FULL_MAX_H) + BLOCK_GAP;
    ensureSpace(needEffort);
    doc.text("Taxa de esforço mensal (Fixa vs Total)", M, y);
    y += 12;
    y = canvasToPage("#rpt-effort", M, y, fullW, { maxH: FULL_MAX_H }) + 24;

    // Página 2: Tabelas (Categorias + Resumo + Regularidade)
    footer();
    doc.addPage();
    y = M;
    header(
      "Detalhe — Categorias & Resumo",
      new Date().toLocaleDateString("pt-PT"),
    );

    // === SEÇÃO: Estratégia & Plano de Ação ===
    if (_strategyPDF) {
      ensureSpace(120);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(14);
      doc.setTextColor(REPORT_CFG.brandColor);
      doc.text("Estratégia & Plano de Ação", M, y);
      y += 22;

      // Badges de percentagem da estratégia
      const stratCols = [
        ["Despesas", `${_strategyPDF.pct_expenses}%`],
        ["Investimento", `${_strategyPDF.investment_fund_pct}%`],
        ["Margem Livre", `${_strategyPDF.pct_free}%`]
      ];
      const sCellW = (W - 2 * M) / 3;
      doc.setFontSize(9);
      stratCols.forEach((col, i) => {
        const x = M + i * sCellW;
        doc.setFont("helvetica", "normal");
        doc.setTextColor(100);
        doc.text(col[0], x, y);
        doc.setFont("helvetica", "bold");
        doc.setTextColor(0);
        doc.text(col[1], x, y + 11);
      });
      y += 32;

      const relevantTitles = [
        "Orçamento de Despesas",
        "Investimento Mensal",
        "Fundo de Emergência",
        "Margem Livre"
      ];

      const drawGoal = (o) => {
        ensureSpace(45);
        const ratio = o._target ? o._current / o._target : 0;
        const progress = Math.min(1, ratio);
        const pct = (ratio * 100).toFixed(0);
        
        doc.setFont("helvetica", "bold");
        doc.setFontSize(10);
        doc.setTextColor(0);
        doc.text(`${o.title} (${pct}%)`, M, y);
        
        doc.setFont("helvetica", "normal");
        doc.setFontSize(9);
        doc.setTextColor(100);
        const detail = `${money(o._current)} de ${money(o._target)}`;
        doc.text(detail, W - M, y, { align: "right" });
        y += 8;
        
        const barW = W - 2 * M;
        const barH = 6;
        doc.setFillColor(240); 
        doc.roundedRect(M, y, barW, barH, 3, 3, "F");
        
        // 2 estados (destaque = no caminho, alerta = fora do caminho). Para
        // poupança (savings_goal, ou budget_cap ligado a categoria de
        // poupança), "mais" é sempre melhor: alerta é ficar abaixo de metade.
        const isSavingsLike = o.type !== "budget_cap" || o._isSavingsCategory;
        let color = isSavingsLike
          ? (ratio < 0.5 ? "#b3433a" : "#216354")
          : (ratio < 0.85 ? "#216354" : "#b3433a");
        doc.setFillColor(color);
        if (progress > 0) {
           doc.roundedRect(M, y, barW * progress, barH, 3, 3, "F");
        }
        y += 25;
      };

      if (_objectivesPDF && _objectivesPDF.length > 0) {
        const strategyObjs = _objectivesPDF
          .filter(o => relevantTitles.includes(o.title))
          .sort((a, b) => relevantTitles.indexOf(a.title) - relevantTitles.indexOf(b.title));
        const otherObjs = _objectivesPDF.filter(o => !relevantTitles.includes(o.title));
        
        // 1. Objetivos do Plano de Ação
        if (strategyObjs.length > 0) {
          strategyObjs.forEach(drawGoal);
          y += 10;
        }

        // 2. As Minhas Metas (Restantes)
        if (otherObjs.length > 0) {
          ensureSpace(60);
          doc.setFont("helvetica", "bold");
          doc.setFontSize(12);
          doc.setTextColor(REPORT_CFG.brandColor);
          doc.text("As minhas Metas", M, y);
          y += 18;
          otherObjs.forEach(drawGoal);
          y += 10;
        }
      }
      doc.setTextColor(0);
      doc.setDrawColor(230);
      doc.line(M, y, W - M, y);
      y += 30;
    }

    // tabela util (c/ cabeçalho colorido)
    function tablePDF(title, cols, rows, widths) {
      // cada linha “ocupa” ~14pt + 6 de respiro por bloco
      const TH = 18,
        ROWH = 14,
        GAP = 6;

      // força quebra se faltar espaço para cabeçalho + 4 linhas
      ensureSpace(TH + 4 * ROWH + 24);

      doc.setFont("helvetica", "bold");
      doc.setFontSize(12);
      doc.text(title, M, y);
      y += 8;

      // cabeçalho colorido
      doc.setFillColor(REPORT_CFG.brandColor);
      doc.setTextColor("#ffffff");
      let x = M;
      cols.forEach((h, i) => {
        doc.rect(x, y, widths[i], TH, "F");
        doc.text(h, x + 6, y + 12);
        x += widths[i];
      });
      y += TH + 6;

      // corpo (quebra automática por página)
      doc.setTextColor("#000000");
      doc.setFont("helvetica", "normal");
      for (const r of rows) {
        ensureSpace(ROWH);
        let xi = M;
        r.forEach((cell, i) => {
          const align = i === 0 ? "left" : "right";
          doc.text(
            String(cell),
            xi + (align === "right" ? widths[i] - 2 : 0),
            y,
            {
              align,
            },
          );
          xi += widths[i];
        });
        y += ROWH;
      }
      y += GAP;
    }

    // categorias receitas
    tablePDF(
      "Receitas por categoria",
      ["Categoria", "Total", "%"],
      (_incomeCatPDF || []).map((r) => [
        r.label,
        money(r.value),
        fmtPct(
          r.value /
            ((_incomeCatPDF || []).reduce((a, x) => a + x.value, 0) || 1),
        ),
      ]),
      [W * 0.45, W * 0.25, W * 0.15].map((w) => w * (1 - (2 * M) / W)),
    );

    // categorias despesas
    tablePDF(
      "Despesas por categoria",
      ["Categoria", "Total", "%"],
      (_expenseCatPDF || []).map((r) => [
        r.label,
        money(r.value),
        fmtPct(
          r.value /
            ((_expenseCatPDF || []).reduce((a, x) => a + x.value, 0) || 1),
        ),
      ]),
      [W * 0.45, W * 0.25, W * 0.15].map((w) => w * (1 - (2 * M) / W)),
    );

    // resumo mensal
    tablePDF(
      "Resumo mensal & liquidez",
      ["Mês", "Receitas", "Despesas", "Poupanças", "Saldo", "Liquidez"],
      (_monthlyPDF || []).map((r) => [
        r.m,
        money(r.inc),
        money(r.exp),
        money(r.sav),
        money(r.net),
        money(r.liq),
      ]),
      [80, 80, 80, 80, 80, 90],
    );

    // regularidade (somatório)
    tablePDF(
      "Despesas por regularidade",
      ["Regularidade", "Total"],
      (_regularityAggPDF || []).map((r) => [r.label, money(r.value)]),
      [W * 0.55, W * 0.25].map((w) => w * (1 - (2 * M) / W)),
    );

    // === PÁGINA 3: Análise IA (se existir) ===
    if (REPORT_CFG.aiAnalysis) {
      footer();
      doc.addPage();
      y = M;
      header("Análise Inteligente (IA)", new Date().toLocaleDateString("pt-PT"));

      doc.setFont("helvetica", "bold");
      doc.setFontSize(14);
      doc.setTextColor(REPORT_CFG.brandColor);
      doc.text("Insights & Recomendações Estratégicas", M, y);
      y += 24;

      doc.setFont("helvetica", "normal");
      doc.setFontSize(11);
      doc.setTextColor(50);

      // Divide o texto em linhas para caber na página
      const splitText = doc.splitTextToSize(REPORT_CFG.aiAnalysis, W - 2 * M);
      splitText.forEach((line) => {
        if (y > CONTENT_BOTTOM) {
          footer();
          doc.addPage();
          y = M;
          header(
            "Análise Inteligente (IA) — cont.",
            new Date().toLocaleDateString("pt-PT"),
          );
        }
        // Bold basic detection (naive but works for Gemini's **text**)
        if (line.includes("**")) {
          const parts = line.split("**");
          let curX = M;
          parts.forEach((p, idx) => {
            if (idx % 2 === 1) doc.setFont("helvetica", "bold");
            else doc.setFont("helvetica", "normal");
            doc.text(p, curX, y);
            curX += doc.getTextWidth(p);
          });
        } else {
          doc.text(line, M, y);
        }
        y += 16;
      });
    }

    // numeração & rodapé
    const pageCount = doc.internal.getNumberOfPages();
    for (let i = 1; i <= pageCount; i++) {
      doc.setPage(i);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(120);
      doc.text(`Página ${i} de ${pageCount}`, W - M, H - M + 12, {
        align: "right",
      });
      doc.text("antonioappleton@gmail.com | WiseBudget®", M, H - M + 12);
      doc.setTextColor(0);
    }
    doc.save(REPORT_CFG.filename);
  });

  // =================== TUTORIAIS / CONTA PARTILHADA / SESSAO / PASSWORD =================
  const PROJECT_ADMIN_EMAIL = "antonioappleton@gmail.com";
  let lastGeneratedShareCode = "";

  function escapeTutorialHtml(value) {
    return String(value || "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  async function loadSettingsTutorials() {
    const list = $("#settings-tutorials-list");
    const adminBtn = $("#btn-admin-tutorials");
    if (!list) return;

    try {
      const {
        data: { user },
      } = await sb.auth.getUser();

      if (adminBtn) {
        adminBtn.classList.toggle(
          "hidden",
          String(user?.email || "").toLowerCase() !== PROJECT_ADMIN_EMAIL,
        );
      }

      const { data, error } = await sb
        .from("app_tutorials")
        .select("id,title,description,image_url,video_url,sort_order")
        .eq("is_published", true)
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: false });

      if (error) throw error;

      if (!data?.length) {
        list.innerHTML = "<div class='muted'>Ainda não existem tutoriais publicados.</div>";
        return;
      }

      list.innerHTML = data.map((item) => `
        <article class="settings-tutorial-card">
          ${item.image_url ? `<img src="${escapeTutorialHtml(item.image_url)}" alt="">` : "<div class='settings-tutorial-thumb'></div>"}
          <div class="settings-tutorial-card__body">
            <h4>${escapeTutorialHtml(item.title)}</h4>
            ${item.description ? `<p>${escapeTutorialHtml(item.description)}</p>` : ""}
          </div>
          ${item.video_url ? `
            <a class="tutorial-play-btn" href="${escapeTutorialHtml(item.video_url)}" target="_blank" rel="noopener noreferrer" title="Abrir video">
              <span class="material-symbols-outlined">play_circle</span>
            </a>` : ""}
        </article>
      `).join("");
    } catch (e) {
      console.warn("[tutorials] load error", e);
      list.innerHTML = "<div class='muted'>Tutoriais indisponíveis. Confirma a migração no Supabase.</div>";
    }
  }

  function normalizeShareCode(value) {
    return String(value || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "");
  }

  async function loadHouseholdContext() {
    const nameEl = $("#shared-household-name");
    const metaEl = $("#shared-household-meta");
    if (!nameEl || !metaEl) return;

    try {
      const { data, error } = await sb.rpc("get_household_context");
      if (error) throw error;
      const ctx = Array.isArray(data) ? data[0] : data;

      if (!ctx) {
        nameEl.textContent = "Conta financeira";
        metaEl.textContent = "Executa a migracao de contas partilhadas no SQL Editor.";
        return;
      }

      nameEl.textContent = ctx.household_name || "Conta financeira";
      const role = ctx.role === "owner" ? "Owner" : ctx.role === "admin" ? "Admin" : "Membro";
      const members = Number(ctx.members_count || 1);
      metaEl.textContent = `${role} - ${members} ${members === 1 ? "membro" : "membros"}`;
    } catch (e) {
      console.warn("[shared-account] context error", e);
      if (metaEl) metaEl.textContent = "Backend ainda nao configurado para contas partilhadas.";
    }
  }

  $("#btn-generate-share-code")?.addEventListener("click", async () => {
    const btn = $("#btn-generate-share-code");
    const out = $("#share-code-output");
    const copy = $("#btn-copy-share-code");
    const hint = $("#share-code-hint");
    const old = btn?.innerHTML;

    try {
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="material-symbols-outlined">sync</span> A gerar';
      }

      const { data, error } = await sb.rpc("create_household_invite", {
        p_expires_hours: 168,
        p_max_uses: 1,
      });
      if (error) throw error;

      lastGeneratedShareCode = normalizeShareCode(data);
      if (out) out.value = lastGeneratedShareCode;
      if (copy) copy.disabled = !lastGeneratedShareCode;
      if (hint) hint.textContent = "Codigo valido durante 7 dias e para 1 utilizacao.";
      Toast.success("Codigo gerado.");
    } catch (e) {
      Toast.error(e?.message || "Nao foi possivel gerar o codigo.");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = old;
      }
    }
  });

  $("#btn-copy-share-code")?.addEventListener("click", async () => {
    const code = normalizeShareCode($("#share-code-output")?.value);
    if (!code) return;

    try {
      await navigator.clipboard.writeText(code);
      Toast.success("Codigo copiado.");
    } catch {
      $("#share-code-output")?.select();
      Toast.info("Seleciona e copia o codigo.");
    }
  });

  $("#share-code-input")?.addEventListener("input", (ev) => {
    ev.target.value = normalizeShareCode(ev.target.value);
  });

  $("#btn-join-share-code")?.addEventListener("click", async () => {
    const btn = $("#btn-join-share-code");
    const input = $("#share-code-input");
    const code = normalizeShareCode(input?.value);
    const old = btn?.innerHTML;

    if (!code) {
      Toast.error("Insere o codigo recebido.");
      return;
    }

    if (lastGeneratedShareCode && code === lastGeneratedShareCode) {
      Toast.error("Nao podes aderir com o codigo que acabaste de gerar nesta sessao.");
      return;
    }

    try {
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="material-symbols-outlined">sync</span> A aderir';
      }

      const { error } = await sb.rpc("join_household_by_invite", {
        p_code: code,
      });
      if (error) throw error;

      if (input) input.value = "";
      Toast.success("Conta partilhada ligada. A atualizar dados...");
      await loadHouseholdContext();
      setTimeout(() => window.location.reload(), 700);
    } catch (e) {
      Toast.error(e?.message || "Nao foi possivel aderir a conta.");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = old;
      }
    }
  });

  await loadHouseholdContext();
  await loadSettingsTutorials();

  // Mostrar email da sessão
  try {
    const { data } = await sb.auth.getUser();
    const email = data?.user?.email || "—";
    $("#sess-user-email") && ($("#sess-user-email").textContent = email);
  } catch {
    /* ignore */
  }

  // Terminar sessão
  $("#btn-logout")?.addEventListener("click", async () => {
    try {
      await sb.auth.signOut();
      location.reload(); // limpa estado e abre modal de login
    } catch (e) {
      alert(e?.message || "Não foi possível terminar a sessão.");
    }
  });

  // Alterar palavra-passe (re-autentica opcionalmente com a atual)
  $("#btn-change-pass")?.addEventListener("click", async () => {
    const next = $("#set-new-pass")?.value || "";
    const conf = $("#set-new-pass-2")?.value || "";

    if (!next || next.length < 8)
      return alert("A nova palavra-passe deve ter pelo menos 8 caracteres.");
    if (next !== conf) return alert("As novas palavras-passe não coincidem.");

    try {
      const { error } = await sb.auth.updateUser({ password: next });
      if (error) throw error;

      if ($("#set-new-pass")) $("#set-new-pass").value = "";
      if ($("#set-new-pass-2")) $("#set-new-pass-2").value = "";
      alert("Alteração feita com sucesso.");
    } catch (e) {
      alert(e?.message || "Não foi possível alterar a palavra-passe.");
    }
  });

  // ===== GESTÃO DE DADOS (Delete) =====
  $("#btn-del-month")?.addEventListener("click", async () => {
    const val = $("#del-month")?.value;
    if (!val) return alert("Por favor, selecione um mês.");

    if (
      !confirm(
        `ATENÇÃO: Isto irá apagar TODOS os movimentos de ${val}. Esta ação não pode ser desfeita. Continuar?`,
      )
    )
      return;
    if (
      !confirm(
        `Tem a certeza ABSOLUTA? Os dados de ${val} serão perdidos para sempre.`,
      )
    )
      return;

    try {
      const [y, m] = val.split("-");
      // Calculate first and last day of month
      const start = new Date(y, m - 1, 1);
      const end = new Date(y, m, 0); // Last day of previous month (which is current month in loop logic? No: year, month, 0 is last day of month-1. Wait. new Date(2023, 1, 0) is Jan 31? No.
      // JS Date: Month is 0-indexed.
      // input type="month" value="2024-01". y=2024, m=01.
      // start = new Date(2024, 0, 1) -> Jan 1
      // end = new Date(2024, 1, 0) -> Feb 0 -> Jan 31. Correct.
      // But let's be robust:
      // Helper YMD:
      const yStr = start.getFullYear();
      const mStr = String(start.getMonth() + 1).padStart(2, "0");
      const lastDay = new Date(y, m, 0).getDate();

      const fromISO = `${yStr}-${mStr}-01`;
      const toISO = `${yStr}-${mStr}-${lastDay}`;

      await repo.transactions.deleteByRange(fromISO, toISO);
      alert("Movimentos eliminados com sucesso.");
      $("#del-month").value = "";
    } catch (e) {
      alert("Erro ao eliminar: " + (e.message || e));
    }
  });

  // ===== LOGO no modal: tamanho via CSS ou JS opcional =====
  // (mantemos simples; se precisares de ajustar dinamicamente, usa CSS .rep-logo)
  // ... resto do init de settings (importação CSV, relatórios, etc.)
  renderMiniShelf(outlet);

  // ========= ORÇAMENTO DE ESTADO =========
  const budOverlay = $("#budget-overlay");
  const budClose = $("#bud-close");
  const budTargetYear = $("#bud-target-year");
  const budOpenBtn = $("#btn-budget-open");

  if (budTargetYear) budTargetYear.value = new Date().getFullYear() + 1;

  async function calculateBudget() {
    try {
      const targetY = Number(
        budTargetYear?.value || new Date().getFullYear() + 1,
      );
      const baseY = targetY - 1;
      const titleEl = $("#bud-title");
      if (titleEl) titleEl.textContent = `Orçamento de Estado ${targetY}`;

      let expenses = [];
      expenses = await repo.transactions.getFixedExpensesByYear(baseY);

      if (!expenses || expenses.length === 0) {
        throw new Error(`Não foram encontradas despesas fixas em ${baseY} para servir de base.`);
      }

      // Group by category
      const cats = new Map();
      let baseTotal = 0;

      for (const t of expenses) {
        const cid = t.category_id || "uncat";
        const cname = t.categories?.name || "(Sem Categoria)";
        const val = Number(t.amount || 0);

        if (!cats.has(cid))
          cats.set(cid, {
            id: cid,
            name: cname,
            base: 0,
            prop: 0,
            locked: false,
          });
        const c = cats.get(cid);
        c.base += val;
        baseTotal += val;
      }

      // Initial Proposed = Base
      for (const c of cats.values()) {
        c.prop = c.base;
      }

      // Sort logic handled in render but convenient to have list
      const rows = Array.from(cats.values());

      renderBudgetTable(rows, baseTotal);
      budOverlay?.classList.remove("hidden");
    } catch (e) {
      console.error("Budget Calculation Error:", e);
      alert("Erro ao calcular orçamento: " + e.message);
    }
  }

  function renderBudgetTable(rows, baseTotal) {
    const tbody = $("#bud-table tbody");
    if (!tbody) return;
    tbody.innerHTML = "";

    rows
      .sort((a, b) => b.base - a.base)
      .forEach((r) => {
        const tr = document.createElement("tr");
        tr.innerHTML = `
            <td style="padding:8px">${r.name}</td>
            <td style="padding:8px;text-align:right">${money(r.base)}</td>
            <td style="padding:8px;text-align:right">
                <input type="number" step="0.01" value="${r.prop.toFixed(2)}" 
                       style="width:100px;text-align:right;border:1px solid #ccc;border-radius:4px"
                       ${r.locked ? "disabled" : ""}
                       data-cid="${r.id}">
            </td>
            <td style="padding:8px;text-align:center">
                <input type="checkbox" ${
                  r.locked ? "checked" : ""
                } data-lock="${r.id}">
            </td>
        `;

        const input = tr.querySelector("input[type=number]");
        const lock = tr.querySelector("input[type=checkbox]");

        input.addEventListener("change", (e) => {
          r.prop = Number(e.target.value);
          updateBudgetSummary(rows, baseTotal);
        });

        lock.addEventListener("change", (e) => {
          r.locked = e.target.checked;
          input.disabled = r.locked;
        });

        tbody.appendChild(tr);
      });

    updateBudgetSummary(rows, baseTotal);
  }

  function updateBudgetSummary(rows, baseTotal) {
    const propTotal = rows.reduce((s, r) => s + r.prop, 0);
    const diff = propTotal - baseTotal;
    const diffPct = baseTotal ? (diff / baseTotal) * 100 : 0;
    const color = diff > 0 ? "var(--red-500)" : "var(--ui-fab-bg)";

    const summary = $("#bud-summary");
    if (summary) {
      summary.innerHTML = `
        <div class="rpt-kpi"><div>Ano Base (${
          $("#bud-target-year").value - 1
        })</div><strong>${money(baseTotal)}</strong></div>
        <div class="rpt-kpi"><div>Orçamento (${
          $("#bud-target-year").value
        })</div><strong>${money(propTotal)}</strong></div>
        <div class="rpt-kpi"><div>Variação</div><strong style="color:${color}">${
          diff >= 0 ? "+" : ""
        }${diffPct.toFixed(1)}% (${money(diff)})</strong></div>
      `;
    }

    const saveBtn = $("#bud-save");
    if (saveBtn) {
      saveBtn.onclick = async () => {
        if (
          !confirm(
            "Isto irá criar/atualizar objetivos (tetos mensais) para estas categorias. Continuar?",
          )
        )
          return;
        try {
          const uid = await getUserId();

          // Calcular totais globais
          const totalProp = rows.reduce(
            (acc, r) => acc + (r.id === "uncat" ? 0 : Number(r.prop) || 0),
            0,
          );
          const monthlyProp = totalProp / 12;

          // 1. Orçamento Mensal (Usando budget_cap + monthly_cap)
          const { data: existingM } = await sb
            .from("objectives")
            .select("id")
            .eq("type", "budget_cap")
            .eq("title", "Orçamento Mensal (Global)")
            .maybeSingle();

          const payloadM = {
            user_id: uid,
            title: "Orçamento Mensal (Global)",
            type: "budget_cap",
            category_id: null,
            monthly_cap: monthlyProp,
            target_amount: null,
            is_active: true,
          };
          if (existingM) {
            await sb.from("objectives").update(payloadM).eq("id", existingM.id);
          } else {
            await sb.from("objectives").insert(payloadM);
          }

          // 2. Orçamento Anual (Usando budget_cap + target_amount para diferenciar)
          const { data: existingY } = await sb
            .from("objectives")
            .select("id")
            .eq("type", "budget_cap")
            .eq("title", "Orçamento Anual (Global)")
            .maybeSingle();

          const payloadY = {
            user_id: uid,
            title: "Orçamento Anual (Global)",
            type: "budget_cap",
            category_id: null,
            monthly_cap: null,
            target_amount: totalProp,
            is_active: true,
          };
          if (existingY) {
            await sb.from("objectives").update(payloadY).eq("id", existingY.id);
          } else {
            await sb.from("objectives").insert(payloadY);
          }

          alert("Orçamento Global guardado com sucesso!");
          budOverlay?.classList.add("hidden");
        } catch (e) {
          alert("Erro ao guardar: " + e.message);
        }
      };
    }
  }

  budOpenBtn?.addEventListener("click", calculateBudget);
  budClose?.addEventListener("click", () =>
    budOverlay?.classList.add("hidden"),
  );
  $("#bud-cancel")?.addEventListener("click", () =>
    budOverlay?.classList.add("hidden"),
  );
  /* ===== THEME SETTINGS (Strict Global System) == */
  const themeOverlay = $("#theme-overlay");
  const btnThemeOpen = $("#btn-theme-open");
  const btnThemeClose = $("#theme-close");
  const btnThemeSave = $("#thm-save");
  const btnThemeReset = $("#thm-reset");

  // Mapeamento inputs -> keys do user_settings
  const inputs = {
    // Fundo
    bgFile: $("#thm-bg-file"), // File Input
    bgUrl: $("#thm-bg-url"), // Hidden URL
    bgClear: $("#thm-bg-clear"), // Clear btn
    bgStatus: $("#thm-bg-status"), // Status Label

    bgColor: $("#thm-bg"),
    bgBlur: $("#thm-overlay-blur"),

    // Overlay
    overlayCol: $("#thm-overlay-col"),
    overlayOp: $("#thm-overlay-op"),

    // Cartões
    cardBgColor: $("#thm-card"),
    cardOp: $("#thm-opacity"),
    cardBgText: $("#thm-card-bg-text"),
    cardBlur: $("#thm-blur"),

    // Header & Footer
    headerBg: $("#thm-header"),
    fabBg: $("#thm-fab"),

    // Typography
    textMain: $("#thm-text"),
    textSec: $("#thm-muted"),
  };

  // DEFAULT_THEME and applyTheme are now imported at the top level

  // ... (hexAlphaToRgba helper remains)

  // Upload Logic
  async function uploadBackgroundImage(file) {
    if (!file) return null;
    try {
      if (inputs.bgStatus) inputs.bgStatus.textContent = "A carregar...";
      const uid = (await sb.auth.getUser()).data.user.id;
      const ext = file.name.split(".").pop();
      const path = `bg/${uid}/${Date.now()}.${ext}`;

      const { data, error } = await sb.storage
        .from("user-assets")
        .upload(path, file, { cacheControl: "3600", upsert: false });

      if (error) throw error;

      const {
        data: { publicUrl },
      } = sb.storage.from("user-assets").getPublicUrl(path);

      if (inputs.bgStatus) inputs.bgStatus.textContent = "Carregado!";
      return publicUrl;
    } catch (err) {
      console.error("Upload error:", err);
      if (inputs.bgStatus) inputs.bgStatus.textContent = "Erro no upload.";
      alert(
        "Erro ao carregar imagem (Verifique se o bucket 'user-assets' existe e é público).",
      );
      return null;
    }
  }

  // Event Listener for File Input
  inputs.bgFile?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const url = await uploadBackgroundImage(file);
    if (url) {
      if (inputs.bgUrl) inputs.bgUrl.value = url;
      // Trigger live preview
      const s = getSettingsFromInputs();
      applyTheme(s);
    }
  });

  // Listener for manual URL paste
  inputs.bgUrl?.addEventListener("input", () => {
    const s = getSettingsFromInputs();
    applyTheme(s);
  });

  inputs.bgClear?.addEventListener("click", () => {
    if (inputs.bgUrl) inputs.bgUrl.value = "";
    if (inputs.bgFile) inputs.bgFile.value = ""; // clear file input
    if (inputs.bgStatus) inputs.bgStatus.textContent = "Imagem removida.";
    // Trigger live preview
    const s = getSettingsFromInputs();
    applyTheme(s);
  });

  // ... (rest of logic)
  function hexAlphaToRgba(hex, alpha) {
    let r = 0,
      g = 0,
      b = 0;
    if (hex && hex.length === 7) {
      r = parseInt(hex.substring(1, 3), 16);
      g = parseInt(hex.substring(3, 5), 16);
      b = parseInt(hex.substring(5, 7), 16);
    }
    return `rgba(${r},${g},${b},${alpha})`;
  }

  // "#rrggbb" ou "rgb(a)(r,g,b[,a])" → { hex, alpha } para os <input type=color>
  function cssToHexAlpha(css) {
    const s = String(css || "").trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return { hex: s.toLowerCase(), alpha: 1 };
    if (/^#[0-9a-f]{3}$/i.test(s))
      return { hex: "#" + [...s.slice(1)].map((c) => c + c).join("").toLowerCase(), alpha: 1 };
    const m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i);
    if (!m) return null;
    const hex = "#" + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("");
    return { hex, alpha: m[4] !== undefined ? Number(m[4]) : 1 };
  }

  // Load params into inputs
  function loadThemeToInputs() {
    try {
      const visuals = JSON.parse(localStorage.getItem("wb:visuals") || "{}");
      const s = { ...DEFAULT_THEME, ...visuals };

      // Fundo
      if (inputs.bgUrl) inputs.bgUrl.value = s.bg_image_url || "";
      if (inputs.bgColor) inputs.bgColor.value = s.bg_color || "#0b1220";
      if (inputs.bgBlur) {
        inputs.bgBlur.value = s.bg_blur_px || 0;
        $("#thm-overlay-blur-val") &&
          ($("#thm-overlay-blur-val").textContent = s.bg_blur_px + "px");
      }

      // Overlay
      if (inputs.overlayCol)
        inputs.overlayCol.value = s.overlay_color || "#000000"; // Simplificação (assumindo hex ou aceitando string)

      // Card
      if (inputs.cardBgText) inputs.cardBgText.value = s.card_bg_rgba;
      const card = cssToHexAlpha(s.card_bg_rgba);
      if (card && inputs.cardBgColor) inputs.cardBgColor.value = card.hex;
      if (card && inputs.cardOp) inputs.cardOp.value = card.alpha;
      const header = cssToHexAlpha(s.header_bg_rgba);
      if (header && inputs.headerBg) inputs.headerBg.value = header.hex;
      const fab = cssToHexAlpha(s.fab_bg);
      if (fab && inputs.fabBg) inputs.fabBg.value = fab.hex;
      const bg = cssToHexAlpha(s.bg_color);
      if (bg && inputs.bgColor) inputs.bgColor.value = bg.hex;
      if (inputs.cardBlur) {
        inputs.cardBlur.value = s.card_blur_px || 0;
        $("#thm-blur-val") &&
          ($("#thm-blur-val").textContent = s.card_blur_px + "px");
      }

      // Header / Fab
      // Note: we store RGBA in DB but inputs are Color Pickers (Euro-centric UI often wants simple hex).
      // We will assume the user picks a solid color for the base variable or we try to extract hex.
      // For strict correctness, we should store hex in DB if we want 1:1 input mapping, but DB says RGBA.
      // We'll set the input to the fallback hex or try to parse.
      // Simplified: Just set the color if valid hex, else default.

      // Typography
      if (inputs.textMain) inputs.textMain.value = s.text_main || "#0f172a";
      if (inputs.textSec) inputs.textSec.value = s.text_secondary || "#64748b";
    } catch (e) {
      console.warn("Theme load to GUI error", e);
    }
  }

  function getSettingsFromInputs() {
    // 1. Fundo
    const bg_image_url = inputs.bgUrl?.value?.trim() || "";
    const bg_color = inputs.bgColor?.value || "#0b1220";
    const bg_blur_px = Number(inputs.bgBlur?.value || 0);

    // 2. Overlay
    // 2. Overlay
    // Bugfix: Combine Color Picker (Hex) + Opacity Slider -> RGBA
    const ovHex = inputs.overlayCol?.value || "#000000";
    const ovOp = inputs.overlayOp?.value || "0.35";
    const overlay_color = hexAlphaToRgba(ovHex, ovOp);

    // 3. Card logic
    // We combine the picker (Hex) + opacity slider -> RGBA
    // (#thm-card-bg-text não existe no HTML: sem este recurso a cor dos
    // cartões perdia-se ao aplicar.)
    let card_bg_rgba =
      inputs.cardBgText?.value ||
      (inputs.cardBgColor?.value
        ? hexAlphaToRgba(inputs.cardBgColor.value, inputs.cardOp?.value ?? "1")
        : DEFAULT_THEME.card_bg_rgba);

    // 4. Structure
    // Header & Menu share the same color base usually, with slight opacity diffs?
    // User asked "Cor/transparência do header, menu".
    // We will use the Header Picker and generate RGBA for both header/menu for consistency.
    const hHex = inputs.headerBg?.value || "#1b1b1d";
    const header_bg_rgba = hexAlphaToRgba(hHex, "0.95");
    const menu_bg_rgba = hexAlphaToRgba(hHex, "0.98");

    const fab_bg = inputs.fabBg?.value || "#216354";

    const card_blur_px = Number(inputs.cardBlur?.value || 0);
    const card_border_rgba = DEFAULT_THEME.card_border_rgba; // borda neutra visível em fundo claro

    return {
      bg_image_url,
      bg_color,
      bg_blur_px,
      overlay_color,
      card_bg_rgba,
      card_border_rgba,
      card_blur_px,
      header_bg_rgba,
      menu_bg_rgba,
      fab_bg,
      text_main: inputs.textMain?.value || "#0f172a",
      text_secondary: inputs.textSec?.value || "#64748b",
    };
  }

  $("#thm-toggle-advanced")?.addEventListener("click", () => {
    const content = $("#thm-advanced-content");
    const chevron = $("#thm-adv-chevron");
    if (content) {
      const isHidden = content.classList.toggle("hidden");
      if (chevron) chevron.textContent = isHidden ? "expand_more" : "expand_less";
    }
  });

  function syncPreview(s) {
    const previewCard = $("#thm-preview-card");
    const previewHeader = $("#thm-preview-header");
    const previewMenu = $("#thm-preview-menu");
    const previewFab = $("#thm-preview-fab");
    const previewItems = outlet.querySelectorAll(".thm-preview-card-mock");
    const previewText1 = $("#thm-preview-text-1");
    const previewText2 = $("#thm-preview-text-2");

    if (previewCard) {
      previewCard.style.backgroundColor = s.bg_color;
      previewCard.style.backgroundImage = s.bg_image_url ? `url(${s.bg_image_url})` : "none";
      previewCard.style.setProperty("--ov-bg", s.overlay_color);
    }

    if (previewMenu) previewMenu.style.backgroundColor = s.header_bg_rgba;
    if (previewFab) previewFab.style.backgroundColor = s.fab_bg;
    
    previewItems.forEach(item => {
      item.style.backgroundColor = s.card_bg_rgba;
      item.style.backdropFilter = `blur(${s.card_blur_px}px)`;
      item.style.borderColor = s.card_border_rgba;
    });

    if (previewText1) previewText1.style.color = s.text_main;
    if (previewText2) previewText2.style.color = s.text_secondary;
    
    const activeBar = previewMenu?.querySelector(".bar.active");
    if (activeBar) activeBar.style.backgroundColor = s.fab_bg;
  }

  // Presets: base neutra igual em todos, só a cor de destaque (e um ou outro
  // detalhe de estilo, como o desfoque) muda — mantém sempre neutro + 1 cor.
  const PRESETS = {
    familia: {
      bg_color: "#f7f7f6",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "rgba(255,255,255,0.95)",
      card_blur_px: 0,
      header_bg_rgba: "#1b1b1d",
      fab_bg: "#216354",
      text_main: "#18181b",
      text_secondary: "#6b7280"
    },
    investidor: {
      bg_color: "#ffffff",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "rgba(248, 250, 252, 1)",
      card_blur_px: 0,
      header_bg_rgba: "#1b1b1d",
      fab_bg: "#2b4a5e",
      text_main: "#18181b",
      text_secondary: "#6b7280"
    },
    jovem: {
      bg_color: "#f8fafc",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "rgba(255,255,255,0.8)",
      card_blur_px: 10,
      header_bg_rgba: "#1b1b1d",
      fab_bg: "#c2185b",
      text_main: "#18181b",
      text_secondary: "#6b7280"
    },
    executivo: {
      bg_color: "#ffffff",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "#ffffff",
      card_blur_px: 0,
      header_bg_rgba: "#1b1b1d",
      fab_bg: "#3f3f42",
      text_main: "#18181b",
      text_secondary: "#6b7280"
    },
    // Azul-marinho e branco: estrutura marinho, cartões brancos sobre um
    // fundo com um toque frio de azul.
    marinho: {
      bg_color: "#f3f6fb",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "#ffffff",
      card_border_rgba: "rgba(11,31,58,0.10)",
      card_blur_px: 0,
      header_bg_rgba: "#0b1f3a",
      menu_bg_rgba: "rgba(11,31,58,0.98)",
      fab_bg: "#1e4d8c",
      text_main: "#0b1f3a",
      text_secondary: "#5b6b82"
    },
    // Cinzento e branco: grafite suave, sem cor de destaque saturada.
    grafite: {
      bg_color: "#f1f2f4",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "#ffffff",
      card_border_rgba: "rgba(59,64,72,0.12)",
      card_blur_px: 0,
      header_bg_rgba: "#3b4048",
      menu_bg_rgba: "rgba(59,64,72,0.98)",
      fab_bg: "#5c6672",
      text_main: "#1f2328",
      text_secondary: "#6e7681"
    },
    // Preto e branco: contraste máximo, linhas de cartão bem marcadas.
    monocromo: {
      bg_color: "#ffffff",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "#ffffff",
      card_border_rgba: "rgba(0,0,0,0.18)",
      card_blur_px: 0,
      header_bg_rgba: "#000000",
      menu_bg_rgba: "rgba(0,0,0,0.98)",
      fab_bg: "#000000",
      text_main: "#000000",
      text_secondary: "#555555"
    },
    // Surpresa 1: marinho de meia-noite com dourado envelhecido sobre marfim.
    dourado: {
      bg_color: "#f8f5ee",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "#fffdf8",
      card_border_rgba: "rgba(140,106,42,0.18)",
      card_blur_px: 0,
      header_bg_rgba: "#0a1628",
      menu_bg_rgba: "rgba(10,22,40,0.98)",
      fab_bg: "#8c6a2a",
      text_main: "#0a1628",
      text_secondary: "#6b6457"
    },
    // Surpresa 2: papel quente e tinta, com terracota como destaque.
    papel: {
      bg_color: "#f4efe6",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "#fffcf6",
      card_border_rgba: "rgba(36,41,43,0.12)",
      card_blur_px: 0,
      header_bg_rgba: "#24292b",
      menu_bg_rgba: "rgba(36,41,43,0.98)",
      fab_bg: "#a64b2a",
      text_main: "#24292b",
      text_secondary: "#6f675c"
    },
    // Surpresa 3: nórdico — cinza-azulado com verde-sálvia e vidro suave.
    nordico: {
      bg_color: "#eef2f5",
      bg_blur_px: 0,
      bg_image_url: "",
      overlay_color: "rgba(255,255,255,0)",
      card_bg_rgba: "rgba(255,255,255,0.88)",
      card_border_rgba: "rgba(47,59,71,0.10)",
      card_blur_px: 8,
      header_bg_rgba: "#2f3b47",
      menu_bg_rgba: "rgba(47,59,71,0.98)",
      fab_bg: "#4f7464",
      text_main: "#1e2a33",
      text_secondary: "#65737e"
    }
  };

  // Perfil escolhido na galeria. Enquanto o utilizador não mexer nos ajustes
  // avançados, "Aplicar" grava o perfil completo (fundo, cartões, bordas…) e
  // não só as cores que os campos avançados conseguem representar.
  let selectedPreset = null;

  // Ao abrir o modal, assinala o perfil que corresponde ao tema atual.
  function markActivePreset(s) {
    const match = Object.keys(PRESETS).find(
      (k) =>
        PRESETS[k].fab_bg.toLowerCase() === String(s.fab_bg || "").toLowerCase() &&
        PRESETS[k].bg_color.toLowerCase() === String(s.bg_color || "").toLowerCase(),
    );
    outlet.querySelectorAll(".btn-profile").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.preset === match);
    });
  }

  function selectProfile(name) {
    const p = PRESETS[name];
    if (!p) return;
    
    selectedPreset = name;

    // Marcar botão ativo
    document.querySelectorAll(".btn-profile").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.preset === name);
    });

    // Update inputs (silently)
    if (inputs.bgColor) inputs.bgColor.value = p.bg_color;
    if (inputs.cardBgColor && /^#[0-9a-f]{6}$/i.test(p.card_bg_rgba))
      inputs.cardBgColor.value = p.card_bg_rgba;
    if (inputs.bgUrl) inputs.bgUrl.value = "";
    if (inputs.overlayCol) inputs.overlayCol.value = "#ffffff";
    if (inputs.overlayOp) inputs.overlayOp.value = 0;
    if (inputs.cardBlur) inputs.cardBlur.value = p.card_blur_px;
    if (inputs.cardOp) inputs.cardOp.value = 1;
    if (inputs.fabBg) inputs.fabBg.value = p.fab_bg;
    if (inputs.headerBg) inputs.headerBg.value = p.header_bg_rgba;
    if (inputs.textMain) inputs.textMain.value = p.text_main;
    if (inputs.textSec) inputs.textSec.value = p.text_secondary;

    // Show Preview only
    const s = { ...DEFAULT_THEME, ...p };
    syncPreview(s);
  }

  outlet.querySelectorAll(".btn-profile").forEach(btn => {
    btn.addEventListener("click", () => selectProfile(btn.dataset.preset));
  });

  // Live Preview & Input Logic (Avançados)
  Object.values(inputs).forEach((el) => {
    el?.addEventListener("input", () => {
      selectedPreset = null; // ajuste manual: passa a valer o que está nos campos
      const s = getSettingsFromInputs();
      syncPreview(s);
      
      // Update opacity spans if visible
      const opSpan = $("#thm-opacity-val");
      if (opSpan) opSpan.textContent = inputs.cardOp?.value;
      const ovSpan = $("#thm-overlay-op-val");
      if (ovSpan) ovSpan.textContent = inputs.overlayOp?.value;
      const blurSpan = $("#thm-blur-val");
      if (blurSpan) blurSpan.textContent = inputs.cardBlur?.value + "px";
    });
  });

  $("#btn-theme-open")?.addEventListener("click", () => {
    const overlay = $("#theme-overlay");
    if (overlay) {
      overlay.classList.remove("hidden");
      overlay.removeAttribute("aria-hidden");
      try {
        selectedPreset = null;
        loadThemeToInputs();
        const current = { ...DEFAULT_THEME, ...JSON.parse(localStorage.getItem("wb:visuals") || "{}") };
        markActivePreset(current);
        syncPreview(current);
      } catch (e) {
        console.warn("Theme modal init warning:", e);
      }
    }
  });

  function closeThemeModal(shouldApply = false) {
    if (shouldApply) {
      const s = selectedPreset
        ? { ...DEFAULT_THEME, ...PRESETS[selectedPreset] }
        : getSettingsFromInputs();
      if (!s.card_bg_rgba && inputs.cardBgText)
        s.card_bg_rgba = inputs.cardBgText.value;
      
      applyTheme(s);
      saveGlobalTheme(sb, s).catch(console.error);
    } else {
      // If cancel, revert local preview by reloading original theme
      const visuals = JSON.parse(localStorage.getItem("wb:visuals") || "null");
      applyTheme(visuals || DEFAULT_THEME);
    }
    themeOverlay?.classList.add("hidden");
    themeOverlay?.setAttribute("aria-hidden", "true");
  }

  $("#theme-close")?.addEventListener("click", () => closeThemeModal(false));
  $("#thm-save")?.addEventListener("click", () => closeThemeModal(true));

  $("#thm-reset")?.addEventListener("click", () => {
    if (!confirm("Restaurar as cores padrão?")) return;
    applyTheme(DEFAULT_THEME);
    localStorage.removeItem("wb:visuals");
    saveGlobalTheme(sb, DEFAULT_THEME).catch(console.error);
    closeThemeModal();
  });

  // Init load global theme (ensure visual consistency on navigate)
  const visuals = JSON.parse(localStorage.getItem("wb:visuals") || "null");
  if (visuals) applyTheme(visuals);
  // =============== Alocação de Rendimentos Logic =============
  let allocationChart = null;
  // Guard para evitar listeners duplicados
  let _strategyInitialized = false;

  async function initStrategyLogic() {
    // Usar outlet.querySelector para garantir que os elementos estão no DOM correto
    const q = (sel) => outlet.querySelector(sel);

    const incomeInp     = q("#average-income");
    const expenseInp    = q("#essential-expenses");
    const chips         = outlet.querySelectorAll("#emergency-target-group .chip");
    const warningEl     = q("#allocation-warning");
    const savingsRateEl = q("#diag-savings-rate");
    const effortFixEl   = q("#diag-effort-fixed");
    const effortTotEl   = q("#diag-effort-total");
    const liquidityEl   = q("#diag-liquidity");
    const emergCovEl    = q("#diag-emergency-cover");

    // Se os elementos não existem, o HTML ainda não foi carregado
    if (!incomeInp) {
      console.warn("[Strategy] DOM não pronto, retry em 300ms");
      setTimeout(initStrategyLogic, 300);
      return;
    }

    const ranges = {
      expenses:   q("#range-expenses"),
      investment: q("#range-investment"),
      free:       q("#range-free")
    };
    const displays = {
      expenses:       q("#val-pct-expenses"),
      investment:     q("#val-pct-investment"),
      free:           q("#val-pct-free"),
      emergencyTotal: q("#val-emergency-total")
    };

    // Plano de Ação: 3 fatias que somam 100% (Despesas / Investimento /
    // Margem Livre) + Fundo de Emergência, que é uma meta de acumulação à
    // parte (não uma fatia %, financiada pela Margem Livre até ser atingida).
    let s = {
      income: 0, fixedExpenses: 0, emergencyMonths: 6,
      pctExpenses: 50, pctInvestment: 20, pctFree: 30
    };
    let _monthCount = 0;
    let stratChart = null;
    let _healthMetrics = null;

    // ── Gráfico Doughnut ───────────────────────────────────────────────
    async function renderPie() {
      await ensureChartStack();
      const canvas = q("#alc-pie-chart");
      if (!canvas) return;
      Chart.getChart(canvas)?.destroy();
      stratChart = new Chart(canvas, {
        type: "doughnut",
        data: {
          labels: ["Despesas", "Investimento", "Margem Livre"],
          datasets: [{ data: [s.pctExpenses, s.pctInvestment, s.pctFree],
            backgroundColor: ["#1e594c","#216354","#9a9a96"], borderWidth: 0 }]
        },
        options: { cutout:"70%", plugins:{ legend:{display:false} } }
      });
    }

    // ── Plano de Ação ──────────────────────────────────────────────────
    function renderSuggestedPlan() {
      const list = q("#suggested-goals-list");
      if (!list) return;
      if (s.income <= 0) {
        list.innerHTML = `<p class="muted">Define o teu rendimento para veres as sugestões.</p>`;
        return;
      }
      const mInvest   = s.income * (s.pctInvestment / 100);
      const mFree     = s.income * (s.pctFree       / 100);
      const mExpenses = s.income * (s.pctExpenses   / 100);

      const emergGoal = s.fixedExpenses * s.emergencyMonths;
      const emCov     = _healthMetrics?.emergencyFund?.currentCoverage ?? 0;
      const emNeeded  = Math.max(0, emergGoal - (_healthMetrics?.liquidityAccumulated ?? 0));

      const isShortForFixed = mExpenses < s.fixedExpenses;
      const remainsForVar = Math.max(0, mExpenses - s.fixedExpenses);

      const item = (icon, title, sub, val, cls="") => `
        <div class="suggested-item">
          <div class="icon"><span class="material-symbols-outlined">${icon}</span></div>
          <div class="suggested-info"><strong>${title}</strong><span>${sub}</span></div>
          <div class="suggested-val ${cls}">${val}</div>
        </div>`;

      // Ordem alinhada com os 4 Objetivos que "Ativar Este Plano" cria.
      list.innerHTML =
        item("wallet",         "Orçamento de Despesas",
          isShortForFixed
            ? `<span style="color:var(--red-500); font-weight:700">⚠️ Insuficiente para fixas (${money(s.fixedExpenses)})</span>`
            : `Cobre ${money(s.fixedExpenses)} de fixas | Sobra ${money(remainsForVar)}`,
          money(mExpenses),
          isShortForFixed ? "text-danger" : "") +
        item("trending_up",    "Investimento Mensal",       `${s.pctInvestment}% a crescer`,            money(mInvest)) +
        item("emergency_home", "Fundo de Emergência",
          `Atual: ${emCov.toFixed(1)} meses | Alvo: ${s.emergencyMonths} meses`,
          emNeeded > 0 ? `Faltam ${money(emNeeded)}` : "✅ Atingido",
          emNeeded > 0 ? "" : "text-success") +
        item("beach_access",   "Margem Livre",              `${s.pctFree}% para estilo de vida e Metas`, money(mFree));
    }

    // ── Recalcular ─────────────────────────────────────────────────────
    function recalculate() {
      s.income        = Number(incomeInp?.value || 0);
      s.fixedExpenses = Number(expenseInp?.value || 0);

      const emergTotal = s.fixedExpenses * s.emergencyMonths;
      if (displays.emergencyTotal) displays.emergencyTotal.textContent = money(emergTotal);

      const total = s.pctExpenses + s.pctInvestment + s.pctFree;
      warningEl?.classList.toggle("hidden", total <= 100);

      renderPie();
      renderSuggestedPlan();
    }

    // ── Diagnóstico de Saúde ───────────────────────────────────────────
    function renderDiagnostics(metrics, status) {
      if (!metrics) return;
      const colorMap = {
        excellent: "var(--ui-fab-bg)", healthy: "var(--ui-fab-bg)",
        good: "color-mix(in srgb, var(--ui-fab-bg) 65%, var(--text))",
        risk: "color-mix(in srgb, var(--red-500) 55%, var(--text))",
        concerning: "color-mix(in srgb, var(--red-500) 55%, var(--text))",
        poor: "var(--red-500)", critical: "var(--red-500)"
      };
      const badge = (val, st) =>
        `<span style="color:${colorMap[st] || "var(--muted)"};font-weight:700">${val}</span>`;

      if (savingsRateEl) savingsRateEl.innerHTML = badge(`${metrics.savingsRate}%`,              status.savingsRateStatus);
      if (effortFixEl)   effortFixEl.innerHTML   = badge(`${metrics.effortFixed}%`,             status.effortFixedStatus);
      if (effortTotEl)   effortTotEl.innerHTML   = badge(`${metrics.effortTotal}%`,             status.effortTotalStatus);
      if (liquidityEl)   liquidityEl.innerHTML   = badge(money(metrics.liquidityAccumulated),   status.liquidityStatus);
      if (emergCovEl)    emergCovEl.innerHTML     = badge(
        `${metrics.emergencyFund?.currentCoverage ?? 0} meses`, status.emergencyFundStatus);
    }

    // ── Sugestão automática (com base no histórico real) ────────────────
    function round5(n) {
      return Math.round(n / 5) * 5;
    }

    function suggestAllocationFromHistory() {
      const note = q("#suggest-allocation-note");
      if (!_healthMetrics || _monthCount < 2) {
        if (note) {
          note.textContent = "Ainda não há histórico suficiente (mínimo 2 meses) para sugerir uma alocação personalizada.";
          note.classList.remove("hidden");
        }
        return;
      }

      const { effortTotal, savingsRate } = _healthMetrics;

      // "Despesas" = tudo o que não é poupança dentro do esforço total
      const expensesPct = Math.min(90, Math.max(10, round5(effortTotal - savingsRate)));
      const remainder = Math.max(0, 100 - expensesPct);

      // O remanescente (tudo o que não é despesa) reparte-se entre Investimento
      // e Margem Livre, mantendo a proporção já definida entre os dois — por
      // defeito 40% para Investimento, 60% para Margem Livre.
      const prevInvestment = s.pctInvestment || 0;
      const prevFree = s.pctFree || 0;
      const ratioInvestment = (prevInvestment + prevFree) > 0
        ? prevInvestment / (prevInvestment + prevFree)
        : 0.4;

      let investmentPct = round5(remainder * ratioInvestment);
      let freePct = remainder - investmentPct;

      s.pctExpenses = expensesPct;
      s.pctInvestment = investmentPct;
      s.pctFree = freePct;

      Object.keys(ranges).forEach(key => {
        const prop = "pct" + key[0].toUpperCase() + key.slice(1);
        if (ranges[key]) ranges[key].value = s[prop];
        if (displays[key]) displays[key].textContent = s[prop] + "%";
      });

      if (note) {
        note.textContent = `Sugestão baseada no teu esforço total (${effortTotal}%) e taxa de poupança (${savingsRate}%) reais. Ajusta livremente antes de guardar.`;
        note.classList.remove("hidden");
      }

      recalculate();
    }

    // ── Listeners (registados apenas uma vez) ──────────────────────────
    if (!_strategyInitialized) {
      _strategyInitialized = true;

      [incomeInp, expenseInp].forEach(inp => inp?.addEventListener("input", recalculate));

      chips.forEach(chip => {
        chip.addEventListener("click", () => {
          chips.forEach(c => c.classList.remove("active"));
          chip.classList.add("active");
          s.emergencyMonths = Number(chip.dataset.months);
          recalculate();
        });
      });

      Object.keys(ranges).forEach(key => {
        ranges[key]?.addEventListener("input", e => {
          const val = Number(e.target.value);
          s["pct" + key[0].toUpperCase() + key.slice(1)] = val;
          if (displays[key]) displays[key].textContent = val + "%";
          recalculate();
        });
      });

      q("#btn-suggest-allocation")?.addEventListener("click", suggestAllocationFromHistory);

      // Helper para Objetivos
      async function upsertObjective(uid, title, type, category_id, monthly_cap, target_amount) {
        const { data: existing } = await sb.from("objectives")
          .select("*")
          .eq("title", title)
          .maybeSingle();
          
        const payload = {
          user_id: uid,
          title,
          type,
          category_id,
          monthly_cap: monthly_cap || null,
          target_amount: target_amount || null,
          is_active: true
        };

        if (existing) {
          await sb.from("objectives").update(payload).eq("id", existing.id);
        } else {
          await sb.from("objectives").insert(payload);
        }
      }

      // Desativa (sem apagar histórico) um Objetivo antigo que já não faz
      // parte do Plano de Ação atual — usado para limpar "Poupança (Mensal)"
      // e "Poupança Geral (Anual)" de contas que ativaram o plano antes desta
      // simplificação para 4 itens.
      async function deactivateObjectiveByTitle(uid, title) {
        await sb.from("objectives")
          .update({ is_active: false })
          .eq("user_id", uid)
          .eq("title", title)
          .eq("is_active", true);
      }

      // Guardar no Supabase e gerar Plano de Ação
      q("#btn-save-strategy")?.addEventListener("click", async () => {
        const btn = q("#btn-save-strategy");
        const originalText = btn.innerHTML;
        try {
          btn.disabled = true;
          btn.innerHTML = '<span class="material-symbols-outlined">sync</span> A processar...';
          Toast.info("A guardar e gerar o seu plano...");

          const uid = await getUserId();
          if (!uid) throw new Error("Sessão inválida.");

          // 1. Guardar a estratégia (3 fatias: Despesas/Investimento/Livre;
          // savings_fund_pct fica a 0 — deixou de ser uma fatia separada)
          const { error } = await sb.from("user_settings").upsert({
            user_id:             uid,
            avg_monthly_income:  s.income,
            avg_fixed_expenses:  s.fixedExpenses,
            emergency_months:    s.emergencyMonths,
            pct_expenses:        s.pctExpenses,
            savings_fund_pct:    0,
            investment_fund_pct: s.pctInvestment,
            pct_free:            s.pctFree,
            updated_at:          new Date().toISOString()
          }, { onConflict: "user_id" });
          if (error) throw error;

          // 2. Procurar ou criar categorias
          const { data: catData } = await sb.from("categories")
            .select("id, name, parent_id")
            .eq("kind", "savings");
          const cats = catData || [];

          async function ensureCat(name, parentId = null) {
            const lowName = name.toLowerCase();
            let c = cats.find(x => x.name.toLowerCase() === lowName && x.parent_id === parentId);
            if (!c) {
              const { data: newC, error: errC } = await sb.from("categories")
                .insert({ user_id: uid, name, kind: "savings", parent_id: parentId })
                .select().single();
              if (errC) throw errC;
              cats.push(newC);
              c = newC;
            }
            return c.id;
          }

          // Categoria mãe: "Poupança"
          const parentPoupancaId = await ensureCat("Poupança");

          // Subcategorias (apenas as 3 que o Plano de Ação usa)
          const idEmergencia = await ensureCat("Fundo de Emergência", parentPoupancaId);
          const idInvestimento = await ensureCat("Investimento", parentPoupancaId);
          const idMargemLivre = await ensureCat("Margem Livre", parentPoupancaId);

          // 3. Gerar os 4 Objetivos do Plano de Ação, pela ordem mostrada acima

          const mExpenses = s.income * (s.pctExpenses / 100);
          if (mExpenses > 0) {
            await upsertObjective(uid, "Orçamento de Despesas", "budget_cap", null, mExpenses, null);
          }

          const invMonthly = s.income * (s.pctInvestment / 100);
          if (invMonthly > 0) {
            await upsertObjective(uid, "Investimento Mensal", "budget_cap", idInvestimento, invMonthly, null);
          }

          // Fundo de Emergência (Acumulado) — meta à parte, não uma fatia %
          const emergenciaTarget = s.fixedExpenses * s.emergencyMonths;
          if (emergenciaTarget > 0) {
            await upsertObjective(uid, "Fundo de Emergência", "savings_goal", idEmergencia, null, emergenciaTarget);
          }

          const freeMonthly = s.income * (s.pctFree / 100);
          if (freeMonthly > 0) {
            await upsertObjective(uid, "Margem Livre", "budget_cap", idMargemLivre, freeMonthly, null);
          }

          // Limpa Objetivos de versões anteriores do Plano de Ação que já não existem
          await Promise.all([
            deactivateObjectiveByTitle(uid, "Poupança (Mensal)"),
            deactivateObjectiveByTitle(uid, "Poupança Geral (Anual)"),
            deactivateObjectiveByTitle(uid, "Investimento (Mensal)"),
            deactivateObjectiveByTitle(uid, "Margem Livre (Mensal)"),
          ]);

          Toast.success("Plano ativado! Categorias e Metas criadas.");
        } catch (err) {
          console.error("[Strategy] Save error:", err);
          Toast.error("Erro ao ativar o plano: " + err.message);
        } finally {
          btn.disabled = false;
          btn.innerHTML = originalText;
        }
      });
    }

    // ── Carga de dados (Supabase + Médias dos últimos 4 meses) ─────────
    try {
      const uid = await getUserId();

      // 1. Tentar carregar estratégia previamente guardada
      if (uid) {
        const { data: saved, error: loadErr } = await sb.from("user_settings")
          .select("avg_monthly_income,avg_fixed_expenses,emergency_months,pct_expenses,savings_fund_pct,investment_fund_pct,pct_free")
          .eq("user_id", uid)
          .maybeSingle();

        if (loadErr) console.warn("[Strategy] Load error:", loadErr.message);

        if (saved) {
          s.income          = Number(saved.avg_monthly_income)  || 0;
          s.fixedExpenses   = Number(saved.avg_fixed_expenses)  || 0;
          s.emergencyMonths = Number(saved.emergency_months)    || 6;
          s.pctExpenses     = Number(saved.pct_expenses)        || 50;
          s.pctInvestment   = Number(saved.investment_fund_pct) || 20;
          // "Poupança (Metas)" deixou de ser uma fatia separada — soma-se à
          // Margem Livre, para não perder a % que contas antigas já tinham
          // alocado a essa fatia.
          s.pctFree = (Number(saved.pct_free) || 0) + (Number(saved.savings_fund_pct) || 0);
          if (s.pctExpenses + s.pctInvestment + s.pctFree <= 0) s.pctFree = 30;
        }
      }

      // 2. Calcular médias dos últimos 12 meses (Rendimento Mensal Médio e Despesas Fixas Essenciais)
      const twelveAgo = new Date();
      twelveAgo.setMonth(twelveAgo.getMonth() - 12);
      const dateStr = twelveAgo.toISOString().slice(0, 10);

      const { data: mvs, error: mvsErr } = await sb
        .from("transactions")
        .select("amount, date, expense_nature, transaction_types(code), categories(nature)")
        .gte("date", dateStr);

      if (mvsErr) console.warn("[Strategy] Movimentos error:", mvsErr.message);

      if (mvs?.length) {
        const incMvs = mvs.filter(m => m.transaction_types?.code === "INCOME");
        const expMvs = mvs.filter(m => m.transaction_types?.code === "EXPENSE" && (m.expense_nature === "fixed" || (!m.expense_nature && m.categories?.nature === "fixed")));
        const totalInc = incMvs.reduce((a, m) => a + Math.abs(Number(m.amount)), 0);
        const totalExp = expMvs.reduce((a, m) => a + Math.abs(Number(m.amount)), 0);
        // Dividir por número real de meses com registos (máx 12)
        const datesSet = new Set();
        mvs.forEach(m => { if (m.date) datesSet.add(m.date.slice(0,7)) });
        const nMonths = Math.min(12, datesSet.size) || 12;
        
        s.income = totalInc / nMonths;
        s.fixedExpenses = totalExp / nMonths;
      }

      // Preencher inputs
      if (incomeInp)  incomeInp.value  = s.income.toFixed(2);
      if (expenseInp) expenseInp.value = s.fixedExpenses.toFixed(2);

      // Sincronizar sliders
      Object.keys(ranges).forEach(key => {
        const prop = "pct" + key[0].toUpperCase() + key.slice(1);
        if (ranges[key])  ranges[key].value              = s[prop];
        if (displays[key]) displays[key].textContent     = s[prop] + "%";
      });

      // Sincronizar chip ativo
      chips.forEach(c =>
        c.classList.toggle("active", Number(c.dataset.months) === s.emergencyMonths)
      );

      // Botão de Ajuda
      const btnHelp = q("#btn-help-strat") || document.getElementById("btn-help-strat");
      const guide = q("#strat-guide") || document.getElementById("strat-guide");
      if (btnHelp && guide) {
        btnHelp.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          guide.classList.toggle("hidden");
        };
      }

      // 3. Calcular healthMetrics com os dados do ano atual
      const currentYear = new Date().getFullYear();
      const startOfYear = `${currentYear}-01-01`;
      const { data: allMvs, error: allErr } = await sb
        .from("transactions")
        .select("amount, date, expense_nature, transaction_types(code), categories(nature)")
        .gte("date", startOfYear)
        .order("date", { ascending: true });

      if (allErr) console.warn("[Strategy] HealthMetrics fetch error:", allErr.message);

      if (allMvs?.length) {
        const byMonth = {};
        allMvs.forEach(m => {
          const mo = m.date.slice(0, 7);
          if (!byMonth[mo]) byMonth[mo] = { month: mo, income: 0, expense: 0, savings: 0, fixed: 0, variable: 0 };
          const amt = Math.abs(Number(m.amount));
          const code = m.transaction_types?.code;
          const isFixed = m.expense_nature === "fixed" || (!m.expense_nature && m.categories?.nature === "fixed");

          if (code === "INCOME")  byMonth[mo].income  += amt;
          if (code === "EXPENSE") { 
             byMonth[mo].expense += amt; 
             if (isFixed) byMonth[mo].fixed += amt; 
             else byMonth[mo].variable += amt; 
          }
          if (code === "SAVINGS") byMonth[mo].savings  += amt;
        });

        const monthlyData = Object.values(byMonth).sort((a, b) => a.month.localeCompare(b.month));
        // net = income - expense - savings (expense e savings são positivos aqui)
        monthlyData.forEach(m => { m.net = m.income - m.expense - m.savings; });

        _monthCount = monthlyData.length;
        _healthMetrics = calculateHealthMetrics(monthlyData, {});
        const status   = getHealthStatus(_healthMetrics);
        renderDiagnostics(_healthMetrics, status);
      }

    } catch (err) {
      console.error("[Strategy] Init error:", err);
    }

    // Sempre recalcular no fim
    recalculate();
  }

  // Inicializa ao carregar a tab plano
  setTimeout(initStrategyLogic, 200);
} // end init
