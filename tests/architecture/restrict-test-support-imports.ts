import type { RuleTester } from 'oxlint/plugins-dev';

// Oxlint exposes its rule type through RuleTester.run.
type Rule = Parameters<RuleTester['run']>[1];

const noDynamicTestSupport: Rule = {
  create(context) {
    return {
      ImportExpression(node) {
        // allowImportNames checks static bindings only. Keep other literal
        // imports subject to no-restricted-imports, but fail closed on computed paths.
        const { source } = node;
        if (source.type !== 'Literal' || typeof source.value !== 'string') {
          context.report({
            node,
            message: '基准的动态导入须使用字符串字面量，以便检查依赖边界',
          });
        } else if (source.value === '@fokink/mud-test-support') {
          context.report({
            node,
            message: '基准不得动态导入共享测试包；请静态导入允许的工具名',
          });
        }
      },
    };
  },
};

export default {
  meta: { name: 'fokink-restrictions' },
  rules: { 'no-dynamic-test-support': noDynamicTestSupport },
};
