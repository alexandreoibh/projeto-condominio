# Backlog de segurança e integridade

Itens identificados durante as etapas de segurança que **não** foram corrigidos na etapa em que apareceram. Cada item exige análise e autorização próprias antes de qualquer correção.

| # | Item | Origem | Impacto atual | Status |
|---|---|---|---|---|
| BL-01 | **FK legada** `fk_fin_inadimplencia_receita`: `"condominio-bh".tb_fin_inadimplencia.id_receita` referencia **`public.tb_fin_receitas`**, e não `"condominio-bh".tb_fin_receitas` (a tabela usada pela aplicação). Com `ON DELETE CASCADE` | validação do backup pré-B2.2.3 (02/12/2026) | `tb_fin_inadimplencia` com 0 linhas na data. Uma inadimplência nova referenciando uma receita do schema da aplicação pode ser recusada ou apontar para a tabela errada | aberto (sem correção na B2.2.3) |
| BL-02 | `"condominio-bh".tb_consumo_tipo.tipo_cobranca` usa **`public.tipo_cobranca_enum`**. Existe um enum homônimo em `"condominio-bh"` com os rótulos `POR_UNIDADE, POR_M2, FIXO, RATEIO, POR_CONSUMO`; os rótulos do enum em `public` precisam ser conferidos | idem | dependência entre schemas: backups ou cópias só de `"condominio-bh"` não restauram essa tabela | aberto |
| BL-03 | Backups externos precisam incluir o schema `public` (sem filtro de schemas). O backup externo pré-B2.2.3 é parcial; a cópia completa de referência é o snapshot Neon `emorador-pre-b223-20261202` | idem | restauração externa incompleta: `tb_consumo_tipo` e a FK do BL-01 | aberto |
| BL-04 | O DBeaver gerou arquivos de backup de **0 byte** sem erro visível (3 tentativas em 02/12/2026), e uma tentativa de backup completo não gerou arquivo | idem | risco de acreditar num backup inexistente | aberto: sempre conferir tamanho, `pg_restore --list` e SHA-256 |
| BL-05 | HTTP 500 na rota de avatar (foto) do usuário | logs da Vercel na homologação B2.2.3 (exceção E.2-4 do runbook) | foto do usuário falha; detalhes do 500 não analisados. A B2.2 não altera esse código | aberto |
| BL-06 | No `conectar`, o Client Secret, o certificado, a chave e a senha atual passam pela VPS do PHP. Mitigação definitiva: portal de configuração isolado, fora da VPS | auditoria F1 do frontend; riscos residuais F2.1 a F2.2 | uma VPS comprometida pode capturar credenciais na próxima conexão | aberto: requisito **antes** de reativar operações bancárias |
| BL-07 | TOTP para gestores bancários (Google ou Microsoft Authenticator) | aprovado como etapa própria | operações sensíveis protegidas só por senha atual | aberto (aprovado, não iniciado) |
| BL-08 | CSP global (`script-src`) ausente na área logada do frontend | riscos residuais F2.1 | um XSS não tem barreira adicional | aberto |
| BL-09 | Arquivos temporários de upload do PHP são gravados antes da checagem de perfil | riscos residuais F2.1 | `upload_tmp_dir` deve ficar fora da raiz pública, com limites baixos | aberto: conferir na VPS |
| BL-10 | Extrato sem a descrição do lançamento (nome do pagador) para não expor texto livre do banco | F2.1.2 | conciliação só com data, valor, C/D e tipo; exige campos estruturados seguros do backend | aberto |
| BL-11 | Conferir em produção `PROXY_SHARED_SECRET` e `REMOTE_ADDR` corretos no frontend | F2.1.2 | o limite de tentativas por IP da `senha_atual` depende disso | aberto |
| BL-12 | Rota de conectar do Itaú inexistente no frontend; a regra do par certificado/chave está pronta no helper | F2.2 (fora do escopo por decisão) | nenhum hoje (Itaú não conectável pelo frontend) | aberto |
| BL-13 | Evidências da publicação F2.2 (E.6.3). Complementadas: produção × `f430fdbb` conforme às 16:34:23 e repetida às 16:35:14; sem recarga do PHP/OPcache; versão servida = `e328de9a` validada pelo código-fonte da página às 17:56. Falta: horários das janelas de 30 min de log (não transcritos) | E.6.3 do runbook B2.2.3 | rastreabilidade; o resultado declarado não muda | **parcialmente fechado**: só a ressalva das janelas de log permanece |

## Situação da frente bancária (02/12/2026)
| Etapa | Situação |
|---|---|
| Backend B2.2.3 (migration, deploy `c242a02`, homologação H1–H5) | **publicado e homologado** |
| Frontend F2.2 (`e328de9a`, desativação com revogação, par certificado/chave) | **publicado e homologado** em 02/12/2026, 16:35:14 BRT (13/13) |
| Interruptor `BANKING_INTEGRATIONS_ENABLED` | **desligado** (inexistente) |
| Credenciais residuais (id 2, etapa 9 do runbook) | **preservadas**; eliminação exige janela e autorização próprias |
| Homologação integrada completa (etapa 10: DELETE, idempotência, 422/429, 404, reconexão, Itaú) | pendente; só em ambiente de ensaio, nunca em produção |
| Reativação das operações bancárias | fora de escopo; decisão separada, depois de BL-06 e BL-07 |

## Procedimento para tratar um item
1. Diagnóstico somente leitura (produção ou cópia restaurada).
2. Proposta de correção com impacto e rollback.
3. Autorização expressa.
4. Execução em janela, com backup e snapshot.
