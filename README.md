# Life OS · laboratório comercial sintético

Executar com Node.js 24.

```powershell
node --version
npm test -- --test-reporter=tap
```

O laboratório usa SQLite nativo, sem dependências de terceiros, e um dispatcher em processo. O checkout da Etapa 44 descende de `664283ffa3cc83dc4bc1a3b4813ca4a2751a8551`. Os 32 testes dessa referência foram preservados. Testes adicionais usam chaves em memória e bancos temporários descartáveis. Os testes criam processos independentes que partilham o mesmo arquivo SQLite e dados de fonte sintética coerentes.

## Contratos

| Método e caminho | Resultado |
| --- | --- |
| POST /commercial/lab/installations | Registra chave pública P-256. A mesma chave recupera seu ID opaco. |
| POST /commercial/lab/challenges | Entrega nonce de dois minutos vinculado à instalação. |
| POST /commercial/purchases/verify | Valida prova, consulta e confirma a compra sintética e emite recibo quando elegível. Novo vínculo de uma compra existente exige restauração. |
| POST /commercial/entitlement/refresh | Verifica vínculo e estado. Um recibo anterior pode ser retornado dentro de 48 horas. Uma instalação substituída recebe a revisão da revogação. |
| POST /commercial/purchases/restore | Exige prova do aparelho e autorização sintética de restauração. Retorna conflito quando a assinatura já tem três vínculos ativos. |
| POST /commercial/installations/replace | Exige prova da nova chave e autorização sintética de uso único para trocar o vínculo indicado. Desativa o anterior e grava o novo na mesma transação. |
| observeSyntheticEvent | Comando interno que relê a fonte e reconcilia duplicatas e revisões. |

A prova cobre método, rota, instalação, nonce, chave de idempotência e o digest do corpo comercial. A substituição inclui o vínculo escolhido no digest. Recibos não são estendidos por repetição. A resposta antiga perde autoridade após revogação ou substituição. Um nonce novo é necessário ao retomar uma operação transitória. O dispatcher admite somente campos definidos, limita o corpo a 8 KiB e usa um timeout para cada consulta à fonte.

## Dados e concorrência

O limite de três vale por linhagem da assinatura mensal ou anual. As transações SQLite BEGIN IMMEDIATE, restrições únicas e gatilhos impedem um quarto vínculo. Uma troca não expulsa silenciosamente outros aparelhos. Reinstalação com nova chave segue restauração ou substituição. Uma redefinição do perfil pessoal é alheia à identidade comercial. IMEI, telefone, e-mail e conta on-line Life OS não integram o contrato.

A migração da Etapa 43 adiciona estado ativo ao vínculo, índice, configuração, janelas de limite e registro das autorizações de substituição consumidas. Ela preserva linhagem, recibos, desafios, eventos e operações pendentes. Um legado com mais de três vínculos exige conciliação explícita e a migração aborta sem escolher um aparelho. WAL e sincronização FULL permanecem. Há reabertura, rollback, recuperação após encerramento de processo e restauração com SQLite Online Backup.

Limites por instalação e eventos usam contadores SQLite compartilhados com janela de minuto. A proteção geral do dispatcher continua por processo. Processos da mesma bancada devem compartilhar relógio, fonte de compras coerente, histórico de chaves e configuração de HMAC. A impressão da chave de indexação fica no banco para rejeitar processos com outra configuração. Os testes modelam resposta de fonte com atraso, revisões monotônicas sintéticas e retenção de autoridade pelo SQLite. A garantia distribuída de produção depende do provedor, do controle de custos e de proteção global ainda não escolhidos.

## Recibos e custódia

ES256 fixa algoritmo, emissor, público, versão, produto, plano, pacote, instalação, estado, revisão, ID do recibo e datas. O vencimento é o menor prazo entre a emissão confirmada mais 30 dias e a validade comercial. A revalidação tem intervalo de 48 horas. Falha, timeout e reprocessamento sem nova informação não prorrogam recibos. O keyset de laboratório vira a chave ativa no instante de corte e mantém a chave anterior verificável durante a janela máxima offline. Chaves públicas recuperadas podem verificar recibos vigentes. As privadas de teste existem somente no processo.

Uma instalação substituída totalmente offline pode continuar usando um recibo já válido até o vencimento. Ao reencontrar a fonte, deve conservar o estado de revogação de maior revisão. O cliente futuro precisa de âncora temporal e relógio monotônico, regras de reboot e rollback, estado protegido contra restauração antiga e tratamento explícito de relógio suspeito. A versão atual não integra cliente Android comercial.

Para futura persistência relacional, manter chaves de linhagem e referência únicas, requisitos de serialização de vínculos, leituras consistentes, idempotência de requisição, revisão monotônica, retenção de nonce e eventos, migração e restauração testada. No PostgreSQL seria necessário qualificar locks por linhagem e tratamento de deadlocks, mudanças na ordem de commit, filas concorrentes, backups e isolamento. A escolha do provedor permanece pendente. O índice HMAC pressupõe segredo estável e rotacionável. Se houver necessidade de reter tokens originais para Google Play, definir armazenamento cifrado, acesso mínimo, retenção e descarte. Testar custódia de chave de emissão, recuperação de segredo HMAC, backup do keyset, acesso e resposta a comprometimento antes de produção. [SQLite](https://www.sqlite.org/isolation.html) · [Node.js SQLite](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html)

A autorização de restauração e troca comprova somente a capacidade da fonte simulada. A posse isolada de um token de compra não prova titularidade na Google Play. Permanecem pendentes a fonte real, a custódia definitiva, RTDN, a escolha de persistência, as políticas globais de abuso e a integração Android/Flutter. Produção e rollout permanecem fechados.
