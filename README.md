# Life OS · laboratório comercial sintético

Executar com Node.js 24.

```powershell
node --version
npm test -- --test-reporter=tap
```

O laboratório usa SQLite nativo por padrão e um dispatcher em processo. O checkout da Etapa 44 descende de `664283ffa3cc83dc4bc1a3b4813ca4a2751a8551`. Os 32 testes dessa referência foram preservados. Testes adicionais usam chaves em memória e bancos temporários descartáveis. Os testes criam processos independentes que partilham o mesmo arquivo SQLite e dados de fonte sintética coerentes. O adaptador PostgreSQL usa o driver `pg`.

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

## PostgreSQL

`createConfiguredRepository` fornece a persistência PostgreSQL explicitamente, sem fallback. O serviço sintético e o adaptador SQLite continuam disponíveis. A opção PostgreSQL usa um pool pequeno, TLS com certificado e hostname verificados, transações curtas e lock transacional de escrita no banco. Requisições externas, como a consulta à origem comercial, acontecem fora desse lock. A capacidade distribuída do pool e a contenção de escrita ainda exigem medição. [SQLite](https://www.sqlite.org/isolation.html) · [Node.js SQLite](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html)

### Autoridade de decisão

O PostgreSQL configurado exige uma identidade de instância em `LIFE_OS_AUTHORITY_INSTANCE`. O ambiente
sintético pode usar `LIFE_OS_AUTHORITY_PROVIDER=local` com os caminhos absolutos `LIFE_OS_AUTHORITY_JOURNAL`,
`LIFE_OS_AUTHORITY_WITNESS` e `LIFE_OS_AUTHORITY_LOCK`, e as chaves HMAC independentes de 32 bytes em
`LIFE_OS_AUTHORITY_JOURNAL_KEY` e `LIFE_OS_AUTHORITY_WITNESS_KEY`. O operador inicializa diário e testemunha enquanto a emissão está fechada.
A reabertura controlada local aceita somente uma fixture sintética.

A configuração `LIFE_OS_AUTHORITY_PROVIDER=external` exige injeção explícita de um provedor que implemente
`life-os-commercial-authority-v1`. O lease precisa verificar a projeção e a certeza, reservar e confirmar
intenções e mediar a assinatura. A configuração de homologação recusa a autoridade local. O repositório
aguarda o provedor e bloqueia emissão quando faltar uma garantia necessária. O contrato do comprovante
ES256 permanece compatível. O protótipo workerd em `fixtures/authority-do` usa confirmação de commit
sintética e exige integração explícita com o PostgreSQL e qualificação remota antes de qualquer uso operacional.


O lock de testemunha coordena processos cooperantes durante uma operação autenticada. Cada mutação comercial
com efeito na projeção registra intenções autenticadas e, no mesmo commit dos efeitos PostgreSQL, uma marca
do digest da intenção. Em caso de commit ambíguo, outro processo verifica a marca e o estado íntegro antes de
confirmar ou abortar no diário. A assinatura ocorre depois da confirmação independente. Nonces, respostas,
comprovantes e tokens Play brutos ficam fora do diário. Vincular a implantação à geração e à instância da
autoridade, com migração e emissão separadas.

O mecanismo local qualificado usa PostgreSQL e armazenamento SQLite durável com dois processos no
mesmo host. A fronteira independente contra perda física, capacidade sustentada e coordenação entre hosts
continuam pendentes. A bancada limita cada tabela projetada a 5.000 registros e o diário a 20.000 entradas,
falhando de modo conservador no limite. Prever uma autoridade compartilhada e uma estratégia de compactação
qualificada antes de operação distribuída.

| Variável | Identidade |
| --- | --- |
| `LIFE_OS_COMMERCIAL_PERSISTENCE=postgresql` | Serviço comercial |
| `LIFE_OS_COMMERCIAL_ENVIRONMENT` | `synthetic`, `homologation` ou `production`, conforme ambiente |
| `LIFE_OS_COMMERCIAL_GENERATION` | UUID independente do arquivo restaurado |
| `LIFE_OS_COMMERCIAL_DATABASE_URL` | Papel de runtime, endpoint de pool do ambiente, TLS completo |
| `LIFE_OS_COMMERCIAL_POOL_MAX` | Máximo por processo, padrão 3 |
| `LIFE_OS_COMMERCIAL_MIGRATION_URL` | Papel de migração, endpoint direto, fora do runtime |
| `LIFE_OS_COMMERCIAL_RUNTIME_ROLE` | Papel PostgreSQL preexistente, opcional para aplicar os grants |

Com as variáveis de migração configuradas para um banco autorizado, `npm run commercial:migrate` aplica as migrações e verifica seu histórico. A inicialização cria o controle de emissão fechado. Abrir a emissão exige um procedimento operacional separado, com identidade, período recuperado e autoridade comercial verificados. O papel de runtime não pode abrir esse controle nem aplicar DDL. A proteção de geração mantém nonces e respostas antigas fora do alcance após restauração.

O índice HMAC pressupõe segredo estável e rotacionável. Se houver necessidade de reter tokens originais para Google Play, definir armazenamento cifrado, acesso mínimo e retenção. Testar a custódia da emissão, a recuperação do HMAC e do keyset e a resposta a comprometimento antes de produção.

A autorização de restauração e troca comprova somente a capacidade da fonte simulada. A posse isolada de um token de compra não prova titularidade na Google Play. Permanecem pendentes a fonte real, a custódia definitiva, a entrega RTDN real, a operação PostgreSQL distribuída e as políticas globais de abuso. Produção e rollout permanecem fechados.

### Integração de autoridade e diário recuperável

A porta externa da etapa 45-G usa o Worker restrito em `wrangler.authority.jsonc`. O runtime e a testemunha usam credenciais distintas. A testemunha consulta o PostgreSQL com papel de leitura, valida a identidade comercial sob o lock transacional, a marca persistida, a projeção e o vínculo da permissão de assinatura. A projeção anterior é conferida pela inversão criptograficamente vinculada dos deltas. Um timeout mantém a emissão fechada até reconsulta. Evite colocar a credencial da testemunha ou a chave ES256 no runtime comercial.

O Durable Object guarda o diário confirmado e ordena a assinatura, a recuperação de comprovantes e a transferência de geração. A exportação tem encadeamento verificável a partir de checkpoint externo e proteção AES-256-GCM com chave em custódia separada. O replay usa somente o destino e permanece em recovery até a promoção operacional. A prova do protocolo em PostgreSQL TLS e workerd local exige a fixture de laboratório. A mera disponibilização do Worker não qualifica uma instalação distribuída.
