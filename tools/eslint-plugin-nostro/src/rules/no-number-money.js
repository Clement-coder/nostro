const AMOUNT_NAMES = new Set([
  "amount",
  "raw",
  "amountRaw",
  "rawAmount",
  "minAmount",
  "maxAmount",
  "offerAmount",
  "requestAmount",
  "sendAmount",
  "destAmount",
  "destMin",
  "sourceAmount",
  "startingBalance",
  "limit",
  "authorizedToMaintainLiabilities",
  "authorized",
  "unauthorized",
  "claimableBalancesAmount",
  "liquidityPoolsAmount",
  "contractsAmount",
]);

const isAmountLikeName = (name) =>
  typeof name === "string" &&
  (AMOUNT_NAMES.has(name) || /(^|[A-Z_])AMOUNT(RAW)?$/.test(name) || /(^|[A-Z_])RAW$/.test(name));

const unwrap = (node) => {
  let n = node;
  while (n && (n.type === "TSAsExpression" || n.type === "TSNonNullExpression" || n.type === "TSSatisfiesExpression" || n.type === "ChainExpression" || n.type === "ParenthesizedExpression")) {
    n = n.expression ?? n;
  }
  return n;
};

const propertyName = (node) => {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
};

const isDecimalLiteral = (node) =>
  node.type === "Literal" && typeof node.value === "string" && /^-?\d+(\.\d+)?$/.test(node.value.trim());

const hasJustification = (source, node) => {
  const comments = source.getCommentsBefore(node).concat(source.getCommentsAfter(node));
  return comments.some((c) => /--\s+\S/.test(c.value));
};

export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow converting money bigint/string values to JS number" },
    schema: [],
    messages: {
      forbidden: "Do not convert money values to number. Keep bigint/raw or decimal strings; use Money helpers for arithmetic.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    const checker = services?.program?.getTypeChecker?.();
    const getType = (node) => {
      try {
        const tsNode = services?.esTreeNodeToTSNodeMap?.get(node);
        return tsNode && checker ? checker.getTypeAtLocation(tsNode) : null;
      } catch {
        return null;
      }
    };
    const typeIs = (node, flag) => {
      const t = getType(node);
      return !!t && (t.flags & flag) !== 0;
    };
    const bigintFlag = services?.program ? 64 /* ts.TypeFlags.BigIntLike */ : 0;
    const stringFlag = services?.program ? 4 /* ts.TypeFlags.StringLike */ : 0;

    const isMoneyish = (node) => {
      const n = unwrap(node);
      if (!n) return false;
      if (n.type === "MemberExpression") {
        const prop = propertyName(n.property);
        if (prop === "raw") return true;
        if (isAmountLikeName(prop)) {
          const obj = unwrap(n.object);
          if (obj?.type === "MemberExpression" && propertyName(obj.property) === "amount") return true;
          if (obj?.type === "Identifier" && ["amount", "money", "m"].includes(obj.name)) return true;
          if (isAmountLikeName(prop) && prop !== "amount") return true;
        }
      }
      if (n.type === "Identifier" && isAmountLikeName(n.name)) {
    if (n.name === "raw") {
      const parent = context.sourceCode.getAncestors(n).at(-1);
      const prop = parent && propertyName(parent.callee?.property);
      if (prop === "fromRaw") return false;
      return bigintFlag ? typeIs(n, bigintFlag) : false;
    }
    return bigintFlag ? typeIs(n, bigintFlag) || typeIs(n, stringFlag) : false;
  }
      if (n.type === "MemberExpression" && propertyName(n.property) === "amount") {
        const parent = context.sourceCode.getAncestors(n).at(-1);
        if (parent?.type === "CallExpression" && propertyName(parent.callee?.property) === "fromRaw") return false;
      }
      if (bigintFlag && typeIs(n, bigintFlag)) {
        const prop = n.type === "MemberExpression" ? propertyName(n.property) : n.type === "Identifier" ? n.name : null;
        if (prop && isAmountLikeName(prop)) return true;
      }
      if (stringFlag && typeIs(n, stringFlag) && n.type === "MemberExpression") {
        const prop = propertyName(n.property);
        if (prop === "amount") return true;
      }
      return false;
    };

    const report = (node) => {
      if (hasJustification(context.sourceCode, node)) return;
      context.report({ node, messageId: "forbidden" });
    };

    return {
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type === "Identifier" && callee.name === "Number") {
          const arg = node.arguments[0];
          if (arg && isMoneyish(arg)) report(node);
        }
        if (callee.type === "Identifier" && callee.name === "parseFloat") {
          const arg = node.arguments[0];
          if (arg && (isMoneyish(arg) || isDecimalLiteral(unwrap(arg)))) report(node);
        }
      },
      UnaryExpression(node) {
        if (node.operator === "+" && isMoneyish(node.argument)) report(node);
      },
    };
  },
};
