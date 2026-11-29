# Autenticação, autorização e segurança

## Keycloak

O realm `COCiber` usa Keycloak como broker de autenticação. A federação opcional LDAP/LDAPS é configurada pelo Keycloak; a aplicação não valida passwords LDAP nem as guarda na sua base de dados.

O realm é importado a partir de `infra/keycloak/realm-cociber.json`. Existem dois clients com responsabilidades diferentes:

- `simoes-api`: confidential, usado pela API e testes direct grant.
- `simoes-web`: public, usado pelo browser com Authorization Code + PKCE. Nunca deve ter client secret.
- `simoes-settings-admin`: confidential; `manage-users` e `query-users` suportam a gestão de roles e a proteção do último ADMIN. `manage-realm` é necessário para criar e editar providers LDAP e mapeadores de grupos através da API administrativa do Keycloak. Esta role dá acesso amplo à configuração do realm; limita o acesso ao segredo do client e à API, e não a atribuas a outros clients.

O segredo de bind só é enviado à API para o teste/gravação e desta para o Keycloak; não é persistido pela aplicação nem devolvido por endpoints. Exige HTTPS entre browser, API e Keycloak em produção. O Keycloak guarda a configuração LDAP. Protege o acesso administrativo e as cópias de segurança da base de dados do Keycloak. Só são aceites URLs `ldaps://` na porta 636; o Keycloak valida certificados através do seu truststore. A sincronização de grupos falha fechada quando um grupo não existe ou não é único.

## API

O `AuthGuard` valida assinatura JWT via JWKS, issuer, audience/azp e a identidade do utilizador. `AUTH_DISABLED=false` deve ser usado quando a API está ligada ao Keycloak.

## Roles suportadas

```text
ADMIN
NETWORK_OPERATOR
SYSTEMS_OPERATOR
AUDITOR
READ_ONLY
```

As roles definem capacidades; os grupos definem os Sites e scopes onde essas capacidades podem ser usadas. `STORAGE_OPERATOR` deixou de ser atribuível e permanece apenas no enum histórico da base de dados para permitir identificar e reassociar utilizadores antigos sem promoção automática.

- `ADMIN` administra toda a plataforma e ignora os scopes dos grupos.
- `NETWORK_OPERATOR` opera IPAM, Discovery, interfaces e equipamentos de rede nos Sites atribuídos.
- `SYSTEMS_OPERATOR` opera a hierarquia física, bastidores e equipamentos nos scopes atribuídos.
- `AUDITOR` lê os recursos atribuídos e consulta Auditoria.
- `READ_ONLY` apenas lê os recursos atribuídos.

Para não administradores, uma associação a um Site torna-o selecionável, mas não concede por si só acesso a dados. IPAM exige ações na associação Grupo–Site; Infraestrutura exige uma ACL aplicável em `SITE`, `BUILDING` ou `ROOM`. Matrizes mais específicas substituem integralmente a matriz herdada.

A lista técnica está em `apps/api/src/auth/roles.ts`. Para adicionar uma role:

1. Criá-la no realm Keycloak.
2. Adicioná-la a `roles.ts`.
3. Adicioná-la ao enum `RoleName` do Prisma.
4. Criar uma migração.
5. Aplicá-la nos controllers com `@Roles('NOME_DA_ROLE')`.

## Proteções base

- Inputs não permitidos são rejeitados.
- CORS é configurável através de `CORS_ORIGINS`.
- Rate limiting global: 100 pedidos por minuto, por utilizador verificado; pedidos anónimos por endereço do cliente. O endereço só vem de `X-Forwarded-For` quando `TRUST_PROXY_HOPS` > 0 (número exato de proxies; `1` com o nginx incluído, `0` sem proxy, para que o cabeçalho não possa ser falsificado). `trustProxy: true` nunca é usado.
- Helmet adiciona headers de segurança.
- Health check não requer autenticação.
- Secrets não devem ser commitados.
- Credenciais de produção não devem reutilizar valores de desenvolvimento.
- Com `NODE_ENV` definido para algo diferente de `development`/`test` (ex.: `production`, `staging`), a API recusa arrancar se `DATABASE_URL` ou `KEYCLOAK_ADMIN_CLIENT_SECRET` ainda tiverem um valor de exemplo (`change-me*`, `keycloak-local-password`). O `deploy.sh` substitui estes valores na instalação.
- Os valores por omissão de desenvolvimento do Keycloak admin (URL local, client id e secret) só se aplicam com `NODE_ENV=development`/`test`, ou com `NODE_ENV` e `KEYCLOAK_ADMIN_URL` ambos por definir (alvo `http://localhost:8080`). Qualquer outro valor de `NODE_ENV` falha fechado.

As verificações de disponibilidade do portal fazem pedidos `HEAD` a URLs configuradas por administradores, com proteção contra SSRF:

- O endereço é verificado depois da resolução DNS, no próprio momento da ligação (sem janela para *DNS rebinding*). São bloqueados loopback (`127.0.0.0/8`, `::1`), redes privadas RFC1918, link-local (`169.254.0.0/16`, `fe80::/10`, incluindo o endpoint de metadados da cloud), CGNAT (`100.64.0.0/10`), `fc00::/7`, `0.0.0.0/8`, multicast e reservados. Endereços IPv4 mapeados em IPv6 são verificados como IPv4.
- Os redirecionamentos nunca são seguidos; se o destino de um redirecionamento resolver para um endereço bloqueado, a ligação fica `BLOCKED`.
- Cada verificação tem 3 s de limite. `POST /application-links/check-all` verifica no máximo 100 ligações por pedido, 10 em paralelo, e não inicia verificações depois de 25 s; `nextOffset` indica onde continuar (`?offset=`).
- Para portais internos, o operador pode autorizar redes específicas com `APPLICATION_LINK_CHECK_ALLOWED_CIDRS` (lista separada por vírgulas, ex.: `10.20.0.0/16,192.168.5.10/32`). Por omissão a lista está vazia e todos os intervalos acima ficam bloqueados.

## Segurança SNMP

- O container SNMP só contacta o `managementIp` e a porta registados num equipamento de rede visível.
- Credenciais são cifradas por envelope AES-256-GCM e o keyring não é guardado no PostgreSQL.
- Cada equipamento usa credenciais distintas para leitura, escrita e traps. Comunidades v2c e chaves v3 são write-only na API.
- SNMPv3 exige `authPriv`; SHA-1 requer compatibilidade explícita e MD5/DES são rejeitados.
- Redis transporta apenas UUIDs e a versão do contrato.
- Traps têm autorização local, validação adicional de origem/credencial, rate limit, limite de 32 KiB e máximo de 128 varbinds.
- Os IPs de escuta são obtidos diretamente do host e validados novamente antes de gerar bindings Docker; a API não aceita endereços arbitrários.
- O agente do host não recebe o keyring e usa uma role PostgreSQL limitada às duas tabelas de configuração de listeners. O acesso ao Docker e aos ficheiros Compose fica restrito à conta operacional do agente.
- SET aceita apenas operações predefinidas, não tem retry automático e está desligado por defeito na API e no worker.
- Discovery SNMP exige um pré-registo por Site e IP com credencial TRAP exclusiva; não existe captura anónima nem wildcard de comunidades.
- O modo opcional de autoteste por Docker Desktop está desligado por defeito, aceita apenas SNMPv3 autenticado e só associa um único pré-registo cujo IP seja uma interface recente e selecionada do host. As origens proxy são allowlisted; aceitar uma origem traduzida arbitrária requer uma segunda flag explícita, apenas para desenvolvimento. O IP observado permanece no evento e este é marcado `SELF_TEST`.
- Quando a aceitação de origem traduzida está ativa, o componente emite um aviso de segurança explícito no arranque; a configuração é recusada se o modo geral de autoteste não estiver também ativo.
- Pré-registos expiram ao fim de 24 horas. O receiver ignora inscrições expiradas e remove o respetivo envelope, mantendo apenas o evento de auditoria.
- Aceitar um candidato transfere o mesmo envelope para uma credencial TRAP do equipamento numa transação; o segredo não é duplicado nem devolvido ao frontend.
- Apenas ADMIN introduz ou elimina segredos de pré-registo. NETWORK_OPERATOR pode aceitar um candidato dentro do seu scope, sem acesso ao segredo.

## Segurança NetApp ONTAP

- A credencial ONTAP é cifrada com o keyring externo SNMP_KEYRING_FILE e não é devolvida pela API.
- A configuração e os snapshots são associados a um único Site e as leituras/alterações são auditadas.
- O cliente ONTAP faz apenas pedidos REST GET, valida origem e paginação, bloqueia redirects e aplica timeout; não implementa operações de escrita.
- Proteção SSRF do endpoint ONTAP: o endereço é verificado ao gravar e de novo em cada pedido, depois da resolução DNS, e a ligação é feita ao endereço verificado (sem janela para *DNS rebinding*; o certificado TLS continua a ser validado pelo nome). Loopback, link-local (incluindo o endpoint de metadados da cloud `169.254.169.254`), `0.0.0.0/8`, multicast e reservados são sempre bloqueados. Redes privadas RFC1918, CGNAT e `fc00::/7` são bloqueadas salvo se autorizadas em `NETAPP_ALLOWED_CIDRS` (ex.: `10.20.0.0/16`). Endereços IPv6 que embutem IPv4 são verificados como IPv4.
- Falhas de refresh atualizam o estado da tentativa sem substituir o último snapshot válido.
- O utilizador ONTAP configurado deve ser read-only. As permissões mínimas exatas e a compatibilidade de API dependem da versão e configuração do equipamento e ainda não foram validadas ao vivo; o projeto não tinha hardware ONTAP nem credenciais de teste disponíveis.

### Ameaças principais

| Ameaça | Risco | Controlo |
|---|---|---|
| Roubo de credenciais na base de dados | Alto | Envelope encryption e keyring externo |
| Job Redis manipulado | Alto | Payload versionado com UUID; destino e operação relidos da base de dados |
| Trap forjada ou flood UDP | Alto | Authorizer, associação a IP/credencial, limites e rate limiting |
| Pré-registo usado por outro emissor | Alto | IP exato, identidade autenticada, expiração de 24h e credencial exclusiva |
| Corrida na aceitação de candidato | Alto | Transação serializable, verificação do IP dentro da transação e operação idempotente |
| Alteração indevida via SET | Crítico | ADMIN, templates allowlisted, flag dupla, preflight e verificação |
| Exposição em logs/erros | Alto | Redaction estrutural e códigos de erro públicos |

Antes de ativar SET deve ser realizado um teste laboratorial por modelo de equipamento e uma revisão de segurança independente.
