// Utilidades de búsqueda tolerante a errores tipográficos, acentos y mayúsculas.
// Se usa tanto en el buscador global del header (SearchOverlay) como en el filtro
// interno de categorías (/productos/:slug).

// Normaliza texto eliminando mayúsculas y acentos/diacríticos para comparar sin fricción
export function normalizeSearchText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

// Colapsa letras repetidas consecutivas (ej. "caddera" -> "cadera", "rodilla" -> "rodila")
function collapseRepeatedChars(text: string): string {
  return text.replace(/(.)\1+/g, "$1");
}

// Extrae palabras/tokens alfanuméricos normalizados y versiones compactas opcionales (ej. SKU sin guiones)
export function extractSearchTokens(normText: string, compactExtras: string[] = []): string[] {
  const baseTokens = normText.split(/[^a-z0-9]+/).filter(Boolean);
  const tokenSet = new Set<string>(baseTokens);

  for (const extra of compactExtras) {
    const compact = normalizeSearchText(extra).replace(/[^a-z0-9]+/g, "");
    if (compact) tokenSet.add(compact);
  }

  return Array.from(tokenSet);
}

// Distancia de Damerau-Levenshtein (alineación óptima de cadenas) con cota máxima:
// considera inserción, borrado, sustitución e intercambio de letras adyacentes como 1 error.
function damerauLevenshtein(a: string, b: string, maxDist: number): number {
  const lenA = a.length;
  const lenB = b.length;

  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  const dp: number[][] = Array.from({ length: lenA + 1 }, () => new Array<number>(lenB + 1).fill(0));

  for (let i = 0; i <= lenA; i++) dp[i][0] = i;
  for (let j = 0; j <= lenB; j++) dp[0][j] = j;

  for (let i = 1; i <= lenA; i++) {
    let rowMin = maxDist + 1;
    const chA = a[i - 1];

    for (let j = 1; j <= lenB; j++) {
      const chB = b[j - 1];
      const cost = chA === chB ? 0 : 1;

      let val = Math.min(
        dp[i - 1][j] + 1,      // eliminación
        dp[i][j - 1] + 1,      // inserción
        dp[i - 1][j - 1] + cost // sustitución
      );

      // Transposición de dos caracteres adyacentes (ej. "caedra" <-> "cadera")
      if (i > 1 && j > 1 && chA === b[j - 2] && a[i - 2] === chB) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }

      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }

    // Poda temprana si ninguna ruta en esta fila puede cumplir maxDist
    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[lenA][lenB];
}

export type TermMatch = {
  score: number;
  highlightToken: string;
};

// Evalúa un término normalizado contra el texto completo y los tokens de un elemento
export function matchSearchTerm(term: string, normText: string, tokens: string[]): TermMatch | null {
  if (!term) return null;

  // 1. Coincidencia exacta o de subcadena directa (máxima prioridad)
  if (tokens.includes(term)) {
    return { score: 100, highlightToken: term };
  }
  if (tokens.some((tok) => tok.startsWith(term))) {
    return { score: 85, highlightToken: term };
  }
  if (normText.includes(term)) {
    return { score: 75, highlightToken: term };
  }

  // No aplicar tolerancia difusa a términos de 1 o 2 caracteres para evitar ruido
  if (term.length < 3) return null;

  // 2. Tolerancia a letras repetidas / omitidas dobles (ej. "caddera" -> "cadera", "cadd" -> "cad...")
  const collapsedTerm = collapseRepeatedChars(term);
  let bestCollapsed: TermMatch | null = null;

  if (collapsedTerm.length >= 3) {
    for (const tok of tokens) {
      if (tok.length < 3) continue;
      const collapsedTok = collapseRepeatedChars(tok);
      if (collapsedTok === collapsedTerm) {
        return { score: 68, highlightToken: tok };
      }
      if (collapsedTok.startsWith(collapsedTerm) && (!bestCollapsed || bestCollapsed.score < 56)) {
        bestCollapsed = { score: 56, highlightToken: tok };
      }
    }
  }
  if (bestCollapsed) return bestCollapsed;

  // 3. Tolerancia difusa (Damerau-Levenshtein) a partir de 4 caracteres
  if (term.length < 4) return null;

  const maxDist = term.length >= 7 ? 2 : 1;
  let bestFuzzy: TermMatch | null = null;

  for (const tok of tokens) {
    if (tok.length < 3) continue;

    // 3a. Comparación contra palabra completa
    const dist = damerauLevenshtein(term, tok, maxDist);
    if (dist <= maxDist) {
      const sameFirstChar = term[0] === tok[0] ? 3 : 0;
      const score = (dist === 1 ? 52 : 34) + sameFirstChar;
      if (!bestFuzzy || score > bestFuzzy.score) {
        bestFuzzy = { score, highlightToken: tok };
      }
    }

    // 3b. Combinación de letras repetidas + 1 error tipográfico (ej. "caaddra" -> "cadera")
    if (collapsedTerm.length >= 5) {
      const collapsedTok = collapseRepeatedChars(tok);
      if (collapsedTok.length >= 4) {
        const cDist = damerauLevenshtein(collapsedTerm, collapsedTok, 1);
        if (cDist <= 1) {
          const score = 44 + (collapsedTerm[0] === collapsedTok[0] ? 2 : 0);
          if (!bestFuzzy || score > bestFuzzy.score) {
            bestFuzzy = { score, highlightToken: tok };
          }
        }
      }
    }

    // 3c. Prefijo difuso mientras el usuario aún está escribiendo (ej. "caed" -> "cadera", "prots" -> "protesis")
    if (tok.length > term.length) {
      const prefixLens = [term.length, term.length - 1, Math.min(tok.length, term.length + 1)];
      for (const pLen of prefixLens) {
        if (pLen < 3) continue;
        const prefix = tok.slice(0, pLen);
        const pDist = damerauLevenshtein(term, prefix, 1);
        if (pDist <= 1) {
          const score = 30 + (term[0] === tok[0] ? 3 : 0);
          if (!bestFuzzy || score > bestFuzzy.score) {
            bestFuzzy = { score, highlightToken: tok };
          }
        }
      }
    }
  }

  return bestFuzzy;
}

export type ScoredMatch = {
  score: number;
  highlightTokens: string[];
};

// Evalúa una consulta completa (varios términos) sobre un elemento indexado y devuelve su puntaje
export function evaluateSearchHit(
  rawQuery: string,
  normText: string,
  tokens: string[],
  normLabel?: string
): ScoredMatch | null {
  const normQuery = normalizeSearchText(rawQuery).trim();
  const terms = normQuery.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return null;

  let totalScore = 0;
  const highlightSet = new Set<string>();

  for (const term of terms) {
    const match = matchSearchTerm(term, normText, tokens);
    if (!match) return null;
    totalScore += match.score;
    highlightSet.add(match.highlightToken);
  }

  // Bonificaciones de relevancia para ordenar mejores coincidencias primero
  if (normLabel) {
    if (normLabel.startsWith(normQuery)) {
      totalScore += 35;
    } else if (normLabel.includes(normQuery)) {
      totalScore += 25;
    } else {
      const labelTokens = extractSearchTokens(normLabel);
      if (terms.every((t) => matchSearchTerm(t, normLabel, labelTokens) !== null)) {
        totalScore += 18;
      }
    }
  } else if (normText.includes(normQuery)) {
    totalScore += 20;
  }

  return {
    score: totalScore,
    highlightTokens: Array.from(highlightSet),
  };
}
