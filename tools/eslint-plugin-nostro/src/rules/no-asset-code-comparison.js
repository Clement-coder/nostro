const CODE_NAMES = new Set(["asset_code", "assetCode", "sold_asset_code", "bought_asset_code"]);
const ISSUER_NAMES = new Set(["asset_issuer", "assetIssuer", "sold_asset_issuer", "bought_asset_issuer", "issuer"]);

const unwrap = (node) => {
  let n = node;
  while (n && ["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "ChainExpression", "ParenthesizedExpression"].includes(n.type)) {
    n = n.expression ?? n;
  }
  return n;
};

const nameOf = (node) => {
  const n = unwrap(node);
  if (!n) return null;
  if (n.type === "Identifier") return n.name;
  if (n.type === "MemberExpression") {
    if (n.property.type === "Identifier") return n.property.name;
    if (n.property.type === "Literal" && typeof n.property.value === "string") return n.property.value;
  }
  return null;
};

const collectNames = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  if (node.type === "Identifier") out.push(node.name);
  if (node.type === "MemberExpression") out.push(nameOf(node.property));
  for (const key of ["left", "right", "object", "property", "expression"]) {
    if (node[key] && typeof node[key] === "object" && node[key].type) collectNames(node[key], out);
  }
  if (Array.isArray(node.arguments)) for (const a of node.arguments) collectNames(a, out);
  return out;
};

const contextHasIssuer = (ancestors) =>
  ancestors.some((n) => n && ["LogicalExpression", "BinaryExpression"].includes(n.type) && collectNames(n).some((name) => ISSUER_NAMES.has(name)));

const hasJustification = (source, node) =>
  source.getCommentsBefore(node).concat(source.getCommentsAfter(node)).some((c) => /--\s+\S/.test(c.value));

export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow comparing asset codes without issuers" },
    schema: [],
    messages: {
      forbidden: "Asset comparisons must include the issuer (CODE:ISSUER), not just the asset code.",
    },
  },
  create(context) {
    return {
      BinaryExpression(node) {
        if (!["===", "!==", "==", "!="].includes(node.operator)) return;
        const ancestors = context.sourceCode.getAncestors(node);
        if (contextHasIssuer(ancestors)) return;
        const names = [nameOf(node.left), nameOf(node.right)];
        if (!names.some((x) => CODE_NAMES.has(x))) return;
        if (hasJustification(context.sourceCode, node)) return;
        context.report({ node, messageId: "forbidden" });
      },
    };
  },
};
