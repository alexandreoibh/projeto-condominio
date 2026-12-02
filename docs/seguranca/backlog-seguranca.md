# Backlog de segurança e integridade

Itens identificados durante as etapas de segurança que **não** foram corrigidos na etapa em que apareceram. Cada item exige análise e autorização próprias antes de qualquer correção.

| # | Item | Origem | Impacto atual | Status |
|---|---|---|---|---|
| BL-01 | **FK legada** `fk_fin_inadimplencia_receita`: `"condominio-bh".tb_fin_inadimplencia.id_receita` referencia **`public.tb_fin_receitas`**, e não `"condominio-bh".tb_fin_receitas` (a tabela usada pela aplicação). Com `ON DELETE CASCADE` | validação do backup pré-B2.2.3 (02/12/2026) | `tb_fin_inadimplencia` com 0 linhas na data. Uma inadimplência nova referenciando uma receita do schema da aplicação pode ser recusada ou apontar para a tabela errada | aberto (sem correção na B2.2.3) |
| BL-02 | `"condominio-bh".tb_consumo_tipo.tipo_cobranca` usa **`public.tipo_cobranca_enum`**. Existe um enum homônimo em `"condominio-bh"` com os rótulos `POR_UNIDADE, POR_M2, FIXO, RATEIO, POR_CONSUMO`; os rótulos do enum em `public` precisam ser conferidos | idem | dependência entre schemas: backups ou cópias só de `"condominio-bh"` não restauram essa tabela | aberto |
| BL-03 | Backups externos precisam incluir o schema `public` (sem filtro de schemas). O backup externo pré-B2.2.3 é parcial; a cópia completa de referência é o snapshot Neon `emorador-pre-b223-20261202` | idem | restauração externa incompleta: `tb_consumo_tipo` e a FK do BL-01 | aberto |
| BL-04 | O DBeaver gerou arquivos de backup de **0 byte** sem erro visível (3 tentativas em 02/12/2026), e uma tentativa de backup completo não gerou arquivo | idem | risco de acreditar num backup inexistente | aberto: sempre conferir tamanho, `pg_restore --list` e SHA-256 |

## Procedimento para tratar um item
1. Diagnóstico somente leitura (produção ou cópia restaurada).
2. Proposta de correção com impacto e rollback.
3. Autorização expressa.
4. Execução em janela, com backup e snapshot.
