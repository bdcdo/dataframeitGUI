import { defineConfig } from "vitest/config";
import config from "./vitest.config";

export default defineConfig({
  ...config,
  test: {
    ...config.test,
    include: ["integration/**/*.test.ts"],
    hookTimeout: 30_000,
    // Os arquivos dividem um banco só. Na imagem do Supabase, o DROP TRIGGER do
    // atomic-writes tranca também as tabelas de auth e storage, e em paralelo dava
    // deadlock com o envio de PDF do persistence.
    fileParallelism: false,
  },
});
