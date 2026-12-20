const isAmountFieldName = (name) => {
  if (typeof name !== "string") return false;
  const lower = name.toLowerCase();
  if (["amount", "balance", "value", "raw", "amountraw", "rawamount"].includes(lower)) return true;
  return /amount|balance/.test(lower);
};

const hasJustification = (source, node) =>
  source.getCommentsBefore(node).concat(source.getCommentsAfter(node)).some((c) => /--\s+\S/.test(c.value));

const isNumberType = (annotation) => {
  if (!annotation) return false;
  if (annotation.type === "TSNumberKeyword") return true;
  if (annotation.type === "TSTypeReference" && annotation.typeName?.type === "Identifier") {
    return ["number", "Number"].includes(annotation.typeName.name);
  }
  if (annotation.type === "TSUnionType") return annotation.types.some(isNumberType);
  return false;
};

export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow number-typed amount-like fields in model/store code" },
    schema: [],
    messages: {
      forbidden: "Amount-like fields must not be typed as number. Use Money (bigint raw + decimals) or a decimal string.",
    },
  },
  create(context) {
    const filename = context.filename ?? context.getFilename?.() ?? "";
    if (!/(^|\/)(model|store|rows)(\/|\.|$)/.test(filename) && !/store\.ts$/.test(filename) && !/rows\.ts$/.test(filename)) {
      return {};
    }
    const check = (node, name, annotation) => {
      if (!isAmountFieldName(name) || !isNumberType(annotation)) return;
      if (hasJustification(context.sourceCode, node)) return;
      context.report({ node, messageId: "forbidden" });
    };
    return {
      TSPropertySignature(node) {
        const name = node.key?.type === "Identifier" ? node.key.name : node.key?.value;
        check(node, name, node.typeAnnotation?.typeAnnotation);
      },
      PropertyDefinition(node) {
        const name = node.key?.type === "Identifier" ? node.key.name : node.key?.value;
        check(node, name, node.typeAnnotation?.typeAnnotation);
      },
    };
  },
};
