/** A QA result as the Studio shows it. Used by the server and by the browser. */
export const reviewOf = (qa) => (qa ? {
  verdict: qa.verdict, summary: qa.summary || '', scores: qa.scores || {},
  issues: Object.entries(qa.issues || {}).flatMap(([area, list]) => (Array.isArray(list) ? list : []).map((x) => ({ area, ...(typeof x === 'string' ? { description: x } : x) }))),
} : undefined);
