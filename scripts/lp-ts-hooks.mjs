/**
 * Lets plain Node (--experimental-strip-types) run the repo's TypeScript
 * scripts: extensionless relative imports resolve to .ts, and the
 * 'server-only' marker package is a no-op outside Next.js.
 *
 *   node --experimental-strip-types --no-warnings --import ./scripts/lp-ts-hooks.mjs scripts/e2e-synthetic.ts
 */
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});
