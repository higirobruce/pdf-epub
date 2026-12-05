import path from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: { '@': path.resolve(__dirname, '.') },
  },
  test: {
    environment: 'node',
    // Every suite shares one upload directory under os.tmpdir(), and the
    // cap test asserts on its contents. Parallel files racing on that
    // directory make the assertion flaky, so run files one at a time.
    fileParallelism: false,
    include: ['lib/**/*.test.ts', 'app/**/*.test.ts'],
  },
})
