import { z } from "zod";

// O zod testa se pode compilar os esquemas com `new Function`, e o navegador
// registra o teste como violação da CSP, mesmo com o erro tratado. Módulo que
// roda no navegador importa o `z` daqui.
z.config({ jitless: true });

export { z };
