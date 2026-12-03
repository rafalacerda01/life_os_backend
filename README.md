# Life OS · laboratório comercial sintético · Etapa 43

Este workspace Git local é separado do aplicativo e do backend legado. As rotas são funções chamadas em processo, sem servidor publicado. Requer Node.js 24 com SQLite nativo. Nenhuma instalação de pacote é necessária.

```powershell
node --version
npm test
```

Os testes criam o próprio catálogo de compras fictícias, chaves ES256 em memória e, nos casos de durabilidade, um SQLite descartável. A fixture fecha a conexão e remove apenas os arquivos que criou. O laboratório não tem adapter Google real, provisionamento de credenciais ou configuração de deploy.

## Operações

| Contrato em processo | Resultado |
| --- | --- |
| POST /commercial/lab/installations | Registra chave pública P-256 e devolve ID pseudônimo. Cadastro repetido da mesma chave mantém o vínculo. |
| POST /commercial/lab/challenges | Desafio curto vinculado à instalação. |
| POST /commercial/purchases/verify | Valida a prova local, lê a fonte sintética, confirma a compra e emite recibo quando elegível. |
| POST /commercial/entitlement/refresh | Exige vínculo e reconsulta a fonte quando elegível. Antes de 48 horas, pode devolver o mesmo recibo válido. |
| POST /commercial/purchases/restore | Exige prova da nova instalação e evidência de restauração disponível no adaptador sintético. A política de quantidade de instalações é apenas de teste. |
| observeSyntheticEvent | Recebe fixture de evento fora do dispatcher público. Reconciliador relê a fonte e deduplica eventos. |

A assinatura da instalação cobre método, caminho, ID, desafio, idempotência e hash do corpo comercial selecionado. O desafio dura dois minutos e só inaugura uma operação. Repetições exatas, com prova válida, podem receber o mesmo resultado dentro da validade e enquanto a revisão seguir corrente. Uma tentativa transitória usa novo desafio. Um recibo substituído ou revogado não é reativado por repetir a requisição. O ledger transacional conserva compra, referência HMAC, identidade, revisão, vínculo e decisão pendente ou confirmada.

O recibo ES256 é fixado em emissor, público, produto, assinatura, chave e vínculo. Seu vencimento é a menor data entre emissão confirmada + 30 intervalos de 24 horas e validade comercial. O verificador aceita até o instante anterior ao vencimento. Revalidação oportunista tem intervalo de 48 h. Falha de fonte ou de emissão não estende recibos. O verificador pode receber uma revisão conhecida ou uma revogação já observada. Dispositivos offline ficam sujeitos ao vencimento local do último recibo válido.

SQLite conserva transações com restrições únicas, WAL e sincronização FULL. A confirmação na fonte simulada é idempotente e reobservada quando o resultado anterior foi ambíguo. Eventos não decidem o entitlement sem consulta à fonte. Sequência autoritativa monotônica é um contrato da simulação. A futura Google Play tem observações próprias, e a ordenação e reconciliação reais precisam de qualificação. O laboratório usa limites locais em memória e fila por referência em um único processo, com SQLite protegendo os pontos de commit e conflito. A suíte não valida distribuição de serviços.

O payload de autorização e os logs não contêm purchase token, conteúdo pessoal, identificador do perfil local ou chave do banco do aplicativo. O armazenamento de teste conserva HMAC do token. Para produção, avaliar criptografia e retenção de tokens, persistência do segredo HMAC, custódia e rotação das chaves de emissão, restauração de backups e retenção de eventos. O cliente futuro deve usar tempo monotônico e estado protegido para impedir regressão após revisão conhecida, incluindo regras explícitas para reboot, restauração e relógio suspeito.

## Limites de uso

A decisão sobre quantidade de instalações, persistência de produção, custódia de chaves, orçamento, trilhas da Play e integração Android continua pendente. O teste de restauração representa autorização declarada pela Google simulada, sem vínculo de identidade física. Nenhum usuário real, identificador comercial real, tráfego para Google Play ou Firebase é necessário. Resultado positivo nesta bancada conserva NO-GO, rollout fechado e a autorização de dados reais bloqueada.
