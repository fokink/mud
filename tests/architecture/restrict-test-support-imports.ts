import type { RuleTester } from 'oxlint/plugins-dev';

// Oxlint exposes its rule type through RuleTester.run.
type Rule = Parameters<RuleTester['run']>[1];

const noDynamicTestSupport: Rule = {
  create(context) {
    return {
      ImportSpecifier(node) {
        // A local loader is not a restricted global. Check the original name
        // before aliasing; no-restricted-properties covers member access.
        const { imported } = node;
        const name =
          imported.type === 'Literal' ? imported.value : imported.name;
        if (name === 'createRequire') {
          context.report({
            node,
            message: '示例和基准不得导入 createRequire，请使用 ESM 导入',
          });
        }
      },
      ImportExpression(node) {
        // allowImportNames checks static bindings only. Keep other literal
        // imports subject to no-restricted-imports, but fail closed on computed paths.
        const { source } = node;
        if (source.type !== 'Literal' || typeof source.value !== 'string') {
          context.report({
            node,
            message: '示例和基准的动态导入须使用字符串字面量，以便检查依赖边界',
          });
        } else if (source.value === '@fokink/mud-test-support') {
          context.report({
            node,
            message: '示例和基准不得动态导入共享测试包',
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
