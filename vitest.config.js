import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['tests/unit/**/*.test.js', 'plugins/*/tests/**/*.test.js'],
        testTimeout: 30000,
        // Setup hooks start the same CLIs and servers the tests do (plan-db init, a route server); on a busy runner the
        // default 10 s cut them off while the test itself would have had 30 s (21.12.2026 check on 210626c).
        hookTimeout: 30000,
    },
});
