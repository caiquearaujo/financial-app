# PDR — Micro-aplicação de Controle Financeiro (Next.js 15+ · React · TypeScript · SQLite)

## 0) Objetivo

### Escopo

Construir uma micro-aplicação **single-user** para controle mensal simplificado de caixa que:

* Mantém **custos fixos permanentes** (*data de pagamento, valor do custo, descrição e estado de pagamento*) com versionamento temporal (edições **a partir** de um mês-alvo, sem efeito retroativo para custos já pagos) e marcação de “**pago**”;
* Sincroniza **faturas de cartão de crédito** do **Organizze** sob demanda, armazenando **somente**: *nome do cartão, data da fatura, valor da fatura e estado de pagamento* (local); esses registros são *somente leitura* (com “pago” **local** para relatórios) e com marcação de “**pago**”;
* Registra **saldo inicial/final** por mês (fonte de verdade do fechamento);
* Mantém **receitas** (*data de recebimento, valor do recebimento, descrição e estado de recebimento*) e marcação de “**recebido**”;
* Gera **visões** mensais (despesas, receitas, faturas, totais, parcial calculado) e **previsão** de saldo final futuro até o “mês alvo”.

### Fora do escopo

* Multiusuário, autenticação social, múltiplas carteiras/contas;
* Edição de faturas do Organizze via API (apenas leitura local);
* Categorias, centros de custo, anexos, conciliação bancária automática.

---

## 1) Arquitetura e stack

* **Front**: Next.js 15+ (App Router), React, TypeScript, Tailwind 4+;
  * **API Routes** para mutações;
  * RSC para telas de leitura com hidratação seletiva.
* **Banco**: SQLite (arquivo `./data/app.db`).
  * ORM **Drizzle**;
  * **Transações** para consistência temporal (edição/encerramento de vigências).
* **Timezone & moeda**: 
  * `America/Sao_Paulo` (-03:00); 
  * Valores em **centavos (inteiro)**;
  * Formatação *pt-BR* (BRL).

* **Integração**: Organizze REST v2;
  * HTTPS;
  * **Basic Auth** (username: email; password: token);
  * **User-Agent obrigatório**;
  * Paginação por período (`start_date`, `end_date`);
  * Base URL: `https://api.organizze.com.br/rest/v2`. ([GitHub][1])

* **Segredos**: via variáveis de ambiente apenas no servidor;
  * `ORGANIZZE_EMAIL`;
  * `ORGANIZZE_TOKEN`;
  * `APP_USER_AGENT`.

* **Qualidade**: 
  * ESLint/Prettier.


---

## 2) Modelo de dados (conceitual → lógico)

### Princípios

* **Temporalidade** para custos fixos: *valid_from_month* / *valid_to_month* (YYYY-MM). Editar “a partir do mês X” = encerrar vigência atual em X-1 e criar nova versão desde X;
* **Estado mensal**: marcações de **pago/recebido** são **por mês** (não na definição do item);
* **Somente leitura** de faturas sincronizadas (com **flag local** `paid_local` para relatórios).

### Tabelas (sugestão)

1. **months**

* `year_month` TEXT(7) PK (YYYY-MM)
* `initial_balance_cents` INTEGER NOT NULL DEFAULT 0
* `final_balance_cents` INTEGER NULL  — **se definido, mês “fechado”**
* `notes` TEXT NULL
* Índices: PK

2. **fixed_cost_series** (identidade lógica do custo permanente)

* `id` TEXT PK (UUID)
* `created_at` DATETIME

3. **fixed_cost_versions** (versões temporais)

* `id` TEXT PK (UUID)
* `series_id` TEXT FK → fixed_cost_series(id)
* `description` TEXT NOT NULL
* `amount_cents` INTEGER NOT NULL
* `due_day` INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 31)  — “data” do item
* `valid_from_month` TEXT NOT NULL (YYYY-MM)
* `valid_to_month` TEXT NULL (YYYY-MM)  — NULL = vigente até… aberto
* Índices: (series_id), (valid_from_month), (valid_to_month), (valid_from_month, valid_to_month)

4. **fixed_cost_payments** (estado mensal)

* `id` TEXT PK (UUID)
* `series_id` TEXT FK
* `year_month` TEXT NOT NULL
* `paid` BOOLEAN NOT NULL DEFAULT 0
* `paid_at` DATETIME NULL
* UNIQUE(series_id, year_month)

5. **revenues**

* `id` TEXT PK (UUID)
* `date` DATE NOT NULL
* `description` TEXT NOT NULL
* `amount_cents` INTEGER NOT NULL
* `received` BOOLEAN NOT NULL DEFAULT 0
* `received_at` DATETIME NULL
* `created_at` DATETIME NOT NULL
* `updated_at` DATETIME NOT NULL
* Índices: (date), (received)

6. **ccards** (cartões do Organizze)

* `external_id` INTEGER PK  — `credit_cards.id` no Organizze
* `name` TEXT NOT NULL
* `closing_day` INTEGER NULL
* `due_day` INTEGER NULL
* `last_sync_at` DATETIME NULL

7. **ccard_invoices** (faturas do Organizze)

* `external_id` INTEGER PK  — `/credit_cards/:id/invoices`
* `credit_card_external_id` INTEGER NOT NULL FK → ccards(external_id)
* `due_date` DATE NOT NULL        — `date`
* `closing_date` DATE NULL        — `closing_date`
* `amount_cents` INTEGER NOT NULL — `amount_cents`
* `payment_amount_cents` INTEGER NULL
* `balance_cents` INTEGER NULL
* `previous_balance_cents` INTEGER NULL
* `paid_local` BOOLEAN NOT NULL DEFAULT 0  — **somente para ignorar em “a pagar”**
* `synced_at` DATETIME NOT NULL
* Índices: (credit_card_external_id, due_date), (synced_at)

8. **sync_runs**

* `id` TEXT PK
* `started_at` DATETIME
* `finished_at` DATETIME
* `status` TEXT CHECK (status IN ('success','error'))
* `params` TEXT  — JSON com mês/ano/ids
* `error` TEXT NULL

> Observação (fonte Organizze): endpoints relevantes — **listar cartões** (`GET /credit_cards`), **detalhar cartão** (`GET /credit_cards/:id`), **listar faturas de um cartão** (`GET /credit_cards/:id/invoices`), **detalhar fatura** (`GET /credit_cards/:id/invoices/:invoice_id`). Campos úteis de faturas incluem `date` (vencimento), `closing_date`, `amount_cents`, `payment_amount_cents`, `balance_cents` e `previous_balance_cents`. Paginação por período usa `start_date` e `end_date`. **Autenticação Basic** e **header User-Agent obrigatório**. ([GitHub][1])

---

## 3) Regras de negócio (detalhadas)

### 3.1 Custos fixos

* **Criar**: definir `description`, `amount_cents`, `due_day` e `valid_from_month`. Cria `series` + primeira `version`.
* **Editar “a partir do mês M”**:

  1. Encontrar versão vigente em M (ou imediatamente anterior com `valid_to_month` NULL).
  2. **Transação**:

     * Atualizar `valid_to_month` da versão vigente para **M-1**.
     * Inserir nova versão com novos campos e `valid_from_month = M` e `valid_to_month = NULL`.
* **Excluir “a partir do mês M”**: igual ao editar, porém a nova versão **não** é criada (apenas encerra em M-1).
* **Marcar como pago (mês)**: inserir/atualizar `fixed_cost_payments` (`paid = 1` para `series_id` + `year_month`).
* **Relatório “a pagar”**: lista **todas as versões vigentes no mês alvo** **menos** as marcadas como pagas em `fixed_cost_payments`.

### 3.2 Receitas

* **CRUD completo**.
* **Marcar “recebido”** define `received = 1` (+ `received_at`).
* **Relatório com saldo**:

  * **Saldo parcial** (mês aberto) considera **apenas receitas marcadas como recebidas** (já impactaram o caixa).
  * Receitas não recebidas entram na **Previsão**.

### 3.3 Faturas (Organizze)

* **Somente leitura** no que tange valores/datas; podem ter `paid_local` (flag da app) para ignorar no “a pagar”.
* **Sincronismo** sob demanda (pelo mês escolhido ou por cartão):

  * Requisita cartões (`/credit_cards`) e faturas do período via `/credit_cards/:id/invoices?start_date=YYYY-01-01&end_date=YYYY-12-31` (ou janela reduzida). Armazena/atualiza em `ccard_invoices` por `external_id`. ([GitHub][1])
* **Relatório “a pagar”**: faturas do **mês** com `paid_local = 0`.

### 3.4 Saldos mensais

* **Inicial**: valor manual (centavos) em `months.initial_balance_cents`.
* **Final**: quando definido, o mês fica **fechado**; relatórios passam a exibir **saldo final** como fonte de verdade.
* **Parcial calculado (mês aberto)**:

  * `SaldoParcial = initial_balance_cents                  + Σ(receitas recebidas no mês)                  - Σ(custos fixos PAGOS no mês)                  - Σ(faturas com paid_local = 1 no mês)`
  * Observação: Se desejar refletir **apenas pagamentos efetivos**, custos/faturas **não pagos** não reduzem o parcial.

### 3.5 Previsão

* Para um mês (ou horizonte de N meses):

  * **Despesas previstas**: soma das **versões vigentes** de custos fixos (independente de `paid`) + **faturas** `paid_local = 0`.
  * **Receitas previstas**: receitas **não recebidas** com `date` no período.
  * **Saldo projetado**:

    * Se **mês anterior fechado**: `saldo_final_anterior + receitas_previstas - despesas_previstas`.
    * Se **mês anterior aberto**: usar `saldo_parcial_anterior` como base.

---

## 4) Fluxos de tela (UX funcional)

### 4.1 Custos fixos

* **Lista por mês**: cards por item (descrição, valor, **data** = `due_day`, status pago do mês).
* **Ações**:

  * *Pagar este mês*: toggle (escreve em `fixed_cost_payments`).
  * *Editar a partir de…*: dialog → escolhe **mês-alvo** (YYYY-MM), altera campos; *call-to-action* explica que meses anteriores ficam inalterados.
  * *Excluir a partir de…*: idem acima, confirmando encerramento.
* **Estados vazios** e **validações** (due_day 1-31; valor > 0).

### 4.2 Receitas

* Tabela com filtros (mês, texto).
* *Adicionar* (data, descrição, valor).
* *Editar/Excluir* livre.
* *Recebido?* toggle + registro `received_at`.

### 4.3 Saldos

* Por mês: `saldo inicial` (obrigatório), `saldo final` (opcional).
* Banner de **status**: “Aberto” (sem final) vs “Fechado” (com final).

### 4.4 Painel mensal (“Resumo”)

* **Somas**: custos fixos vigentes do mês; faturas do mês; total despesas; **estimativa de receita** (recebidas vs previstas); **Saldo parcial** (se aberto) **ou** `Saldo final` (se fechado).
* Botões: “Ir para Custos Fixos”, “Ir para Receitas”, “Editar Saldos”.

### 4.5 Previsão

* Seleção de horizonte (1, 3, 6 meses).
* Tabela por mês: despesas previstas, receitas previstas, **saldo projetado**; tooltips explicando a fórmula.

### 4.6 Sync Organizze

* Campo de **ano** ou **mês alvo** → *Sincronizar agora*.
* Exibe `last_sync_at`, cartões obtidos, faturas armazenadas/atualizadas.
* Mensagens de erro da API (401/422) e *user-agent* ausente (400). ([GitHub][1])

---

## 5) Integração Organizze (detalhes técnicos)

* **Auth**: HTTP **Basic** (username = **email** da conta; password = **token** obtido em *Configurações → API Keys*). **Sempre** enviar header `User-Agent: <AppName> (<email de contato>)`. Base URL `https://api.organizze.com.br/rest/v2`. Responses em **JSON**. ([GitHub][1])
* **Endereços**:

  * `GET /credit_cards` (listar cartões: `id`, `name`, `closing_day`, `due_day` etc.). ([GitHub][1])
  * `GET /credit_cards/:id/invoices` (lista faturas — usar `start_date`/`end_date` para período). Campos: `date` (vencimento), `starting_date`, `closing_date`, `amount_cents`, `payment_amount_cents`, `balance_cents`, `previous_balance_cents`. ([GitHub][1])
  * `GET /credit_cards/:id/invoices/:invoice_id` (detalhe; inclui `transactions`/`payments` se necessário para auditoria). **Não** persistir linhas, apenas cabeçalho. ([GitHub][1])
* **Paginação por período**: se não enviar, faturas limitam ao **ano corrente**; preferir enviar `start_date`/`end_date` alinhados ao ano ou meses de interesse. ([GitHub][1])
* **Idempotência**: *upsert* por `invoice.external_id`.
* **Timeout/Retry**: 10s timeout; 2 tentativas com backoff exponencial (429/5xx).
* **Limites e erros**: tratar 401 (credenciais/tokens inválidos), 400 (User-Agent ausente), 422 (payload inválido). ([GitHub][1])

---

## 6) Cálculos e critérios de aceite

### 6.1 Relatório “Valores a pagar” (mês M)

* **Deve listar**:

  * Custos fixos **vigentes** em M **sem** `fixed_cost_payments.paid`.
  * Faturas com `due_date` em M **e** `paid_local = 0`.
* **Total a pagar** = soma dos itens acima (centavos).
* **Aceite**: marcar um item como pago atualiza a lista e o total **em tempo real**.

### 6.2 Saldo parcial (mês aberto)

* **Deve exibir** fórmula da seção 3.4.
* **Aceite**: alterar “recebido” de uma receita reflete imediatamente no parcial.

### 6.3 Fechamento (mês)

* **Quando** `final_balance_cents` for inserido:

  * Painel mensal troca “Saldo parcial” → “Saldo final”.
  * **Diferença** (diagnóstico): `final_balance_cents - saldo_parcial_calculado` (se ≠ 0, exibir badge “diferença de conciliação”).

### 6.4 Previsão

* **Aceite**: variar horizonte recalcula agregados por mês; excluir/encerrar custo fixo repercute no mês subsequente.

---

## 7) API interna (boundary)

* `POST /api/fixed-costs` (criar série + versão inicial).
* `POST /api/fixed-costs/:seriesId/edit-from` (body: `month`, novos campos) — operação temporal (split).
* `POST /api/fixed-costs/:seriesId/delete-from` (body: `month`) — encerra vigência.
* `POST /api/fixed-costs/:seriesId/pay` (body: `year_month`, `paid`).
* `POST /api/revenues` · `PUT /api/revenues/:id` · `DELETE /api/revenues/:id` · `POST /api/revenues/:id/received`.
* `POST /api/months/:year_month` (criar/atualizar saldos).
* `POST /api/sync/organizze` (body: `year?`, `month?`, `cardIds?`).
* `GET /api/reports/payables?year_month=YYYY-MM`
* `GET /api/reports/forecast?from=YYYY-MM&months=N`

Todos os handlers **transacionais** quando mexerem em vigência.

---

## 8) Validações, erros e UX de falha

* **Campos**:

  * Valor > 0; `due_day` 1–31; datas válidas no fuso `America/Sao_Paulo`.
  * `year_month` regex `^\d{4}-\d{2}$`.
* **Conflitos temporais**:

  * Ao editar/excluir a partir de M: se não existir versão vigente que cubra M, retornar 409 (ou erro de domínio “Sem vigência nesse mês”).
* **Sync**:

  * 401/400 da API exibem CTA “Revisar credenciais/User-Agent”. ([GitHub][1])
  * Guardar último erro em `sync_runs.error` para diagnóstico.

---

## 9) Segurança e privacidade

* **Segredos** somente no servidor; **nunca** expor em client.
* **CORS**: desabilitado para endpoints server-to-server.
* **Headers**: enviar `User-Agent` conforme doc do Organizze. ([GitHub][1])
* **Criptografia opcional**: se gravar credenciais no DB, usar AES-GCM com chave em `ENV`.

---

## 10) Acessibilidade e i18n

* Contraste AA, navegação por teclado, `aria-live` para toasts de sucesso/erro.
* Formatação BRL (`Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })`).
* Máscara de moeda com separador decimal `,`.

---

## 11) Desempenho

* Índices conforme seção 2.
* Consultas mensais usam *range scans* por `year_month`/`due_date`.
* **Memoização** de agregados por mês (ex.: *computed views* em memória) é opcional; prioridade é correção.

---

## 12) Plano de entrega (iterável, passos pequenos)

1. **Fundação (DB + skeleton)**

   * Criar schema `months`, `revenues`.
   * Tela “Saldos” + “Receitas” CRUD simples.
   * **Aceite**: cadastrar saldo inicial e uma receita.

2. **Custos fixos — v1 (lista mensal + pagar)**

   * `fixed_cost_series` + `fixed_cost_versions` + `fixed_cost_payments`.
   * Tela “Custos Fixos” por mês; marcar pago.
   * **Aceite**: relatório “a pagar” com custos.

3. **Custos fixos — v2 (temporalidade)**

   * Implementar *editar/excluir a partir de M* (transação de split).
   * **Aceite**: edição não altera meses passados.

4. **Relatório mensal + parcial**

   * Painel com somas e **saldo parcial** (mês aberto) e *diferença de conciliação*.
   * **Aceite**: parcial varia conforme recibos/pagamentos.

5. **Integração Organizze (somente leitura)**

   * Sync cartões + faturas (janela por ano/mês).
   * Armazenar campos: **nome do cartão, data da fatura, valor, estado de pagamento** (usar `amount_cents`, `payment_amount_cents/balance_cents` apenas para exibir).
   * **Aceite**: faturas existem no DB; listar “a pagar” junto com custos. ([GitHub][1])

6. **Flag local de fatura “paga”**

   * Campo `paid_local`.
   * **Aceite**: marcar como paga remove do “a pagar” (sem alterar dados do Organizze).

7. **Previsão**

   * Cálculo por horizonte (1/3/6 meses).
   * **Aceite**: tabela por mês com saldo projetado.

8. **Fechamento do mês**

   * `final_balance_cents` bloqueia parcial; painel mostra “Fechado”.
   * **Aceite**: diferença de conciliação exibida quando existir.

---

## 13) Especificações de UI (resumo)

* **Design** minimalista, responsivo; grid 12 col; cards com sumários; inputs com máscara BRL; date-picker mensal (YYYY-MM) onde couber.
* Feedback: toasts para sucesso/erro (aria-live).
* Empty states com CTA de criação/sincronização.

---

## 16) DDL (esqueleto)

```sql
CREATE TABLE months (
  year_month TEXT PRIMARY KEY,
  initial_balance_cents INTEGER NOT NULL DEFAULT 0,
  final_balance_cents INTEGER,
  notes TEXT
);

CREATE TABLE fixed_cost_series (
  id TEXT PRIMARY KEY,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE fixed_cost_versions (
  id TEXT PRIMARY KEY,
  series_id TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  due_day INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  valid_from_month TEXT NOT NULL,
  valid_to_month TEXT,
  FOREIGN KEY(series_id) REFERENCES fixed_cost_series(id)
);

CREATE INDEX idx_fcv_series ON fixed_cost_versions(series_id);
CREATE INDEX idx_fcv_from ON fixed_cost_versions(valid_from_month);
CREATE INDEX idx_fcv_to   ON fixed_cost_versions(valid_to_month);

CREATE TABLE fixed_cost_payments (
  id TEXT PRIMARY KEY,
  series_id TEXT NOT NULL,
  year_month TEXT NOT NULL,
  paid INTEGER NOT NULL DEFAULT 0,
  paid_at DATETIME,
  UNIQUE(series_id, year_month),
  FOREIGN KEY(series_id) REFERENCES fixed_cost_series(id)
);

CREATE TABLE revenues (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  received INTEGER NOT NULL DEFAULT 0,
  received_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE ccards (
  external_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  closing_day INTEGER,
  due_day INTEGER,
  last_sync_at DATETIME
);

CREATE TABLE ccard_invoices (
  external_id INTEGER PRIMARY KEY,
  credit_card_external_id INTEGER NOT NULL,
  due_date TEXT NOT NULL,
  closing_date TEXT,
  amount_cents INTEGER NOT NULL,
  payment_amount_cents INTEGER,
  balance_cents INTEGER,
  previous_balance_cents INTEGER,
  paid_local INTEGER NOT NULL DEFAULT 0,
  synced_at DATETIME NOT NULL,
  FOREIGN KEY(credit_card_external_id) REFERENCES ccards(external_id)
);

CREATE TABLE sync_runs (
  id TEXT PRIMARY KEY,
  started_at DATETIME,
  finished_at DATETIME,
  status TEXT,
  params TEXT,
  error TEXT
);
```

---

## 17) Notas finais e decisões

* **Inteiros em centavos** evitam erro de ponto flutuante.
* **Temporalidade** por versão permite histórico completo e atende “sem retroatividade”.
* **Organizze**: manter **somente leitura** (campos de cabeçalho de fatura), com **flag local** para relatórios; obedecer **Basic Auth + User-Agent** e **janela de período**. ([GitHub][1])

[1]: https://github.com/organizze/api-doc "GitHub - organizze/api-doc"
