import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['tests/unit/**/*.test.js', 'plugins/*/tests/**/*.test.js'],
        testTimeout: 30000,
    },
});
