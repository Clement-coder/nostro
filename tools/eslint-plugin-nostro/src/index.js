import noNumberMoney from "./rules/no-number-money.js";
import noAssetCodeComparison from "./rules/no-asset-code-comparison.js";
import noAmountNumberField from "./rules/no-amount-number-field.js";

const plugin = {
  meta: { name: "eslint-plugin-nostro", version: "0.1.0" },
  rules: {
    "no-number-money": noNumberMoney,
    "no-asset-code-comparison": noAssetCodeComparison,
    "no-amount-number-field": noAmountNumberField,
  },
};

export default plugin;
