// Closed topic list for statements, derived from the domain: client meetings,
// interviews, internal meetings, and topics common to all.
//
// Pricing is split into narrow topics (price level, discounts, payment,
// contract, budget) because a single "pricing" topic is too broad. Topic
// keywords (English and Russian, since meetings are held in both) go into the
// model instructions to improve topic assignment.
//
// Topics are a soft label, not a gate: every meaningful statement is listed.
// One that fits no topic gets "other" with a free-text note, and those notes
// are how the list grows.
//
// The list is versioned: a new version adds mm.topics rows with a new
// list_version, and old rows stay because existing labels reference them.

export const TOPIC_LIST_VERSION = "topics-1";

export type Topic = {
  key: string;
  name: string;
  description: string;
  keywordsEn: string[];
  keywordsRu: string[];
};

export const OTHER_TOPIC = "other";

export const TOPICS: readonly Topic[] = [
  // ───────── Client meetings ─────────
  {
    key: "price_level",
    name: "Price level",
    description:
      "What the product or service costs and whether that price is acceptable: list prices, per-seat or per-unit prices, price increases, \"too expensive\", price compared with value.",
    keywordsEn: ["price", "pricing", "cost", "expensive", "cheap", "per seat", "licence fee", "list price", "price increase", "value for money"],
    keywordsRu: ["цена", "стоимость", "дорого", "дёшево", "за место", "лицензия", "прайс", "подорожание"],
  },
  {
    key: "discounts",
    name: "Discounts and concessions",
    description:
      "Asking for, offering, accepting or refusing a discount or another concession: percentages off, free months, pilot pricing, waived fees, extras thrown in.",
    keywordsEn: ["discount", "percent off", "concession", "free months", "pilot price", "waive", "special offer", "match the price"],
    keywordsRu: ["скидка", "уступка", "бесплатно", "бесплатные месяцы", "спеццена", "пилотная цена"],
  },
  {
    key: "payment_billing",
    name: "Payment and invoicing",
    description:
      "How and when the client pays: monthly or annual billing, invoices and their errors, payment terms, prepayment, overdue payments, currency, purchase orders.",
    keywordsEn: ["billing", "invoice", "monthly", "annual", "upfront", "payment terms", "net 30", "purchase order", "overdue", "currency"],
    keywordsRu: ["оплата", "счёт", "счёт-фактура", "помесячно", "ежегодно", "предоплата", "просрочка", "валюта"],
  },
  {
    key: "contract_renewal",
    name: "Contract and renewal",
    description:
      "Contract terms and their renewal: contract length, multi-year terms, price lock or cap, notice period, cancellation terms, signing, legal clauses.",
    keywordsEn: ["contract", "renewal", "renew", "term", "multi-year", "price lock", "price cap", "notice period", "sign", "clause"],
    keywordsRu: ["договор", "контракт", "продление", "срок договора", "многолетний", "фиксация цены", "подписание", "расторжение"],
  },
  {
    key: "client_budget",
    name: "Client budget",
    description:
      "The client's money for this purchase: budget size, budget freezes or cuts, fiscal year, what spending needs approval.",
    keywordsEn: ["budget", "budget freeze", "spend", "fiscal year", "funding", "cost cutting", "allocation"],
    keywordsRu: ["бюджет", "заморозка бюджета", "расходы", "финансовый год", "сокращение затрат"],
  },
  {
    key: "timeline_rollout",
    name: "Timeline and rollout",
    description:
      "Dates and stages of starting or extending use: pilots, go-live dates, rollout phases, onboarding, migration, deadlines and delays.",
    keywordsEn: ["timeline", "deadline", "go-live", "launch", "rollout", "pilot", "onboarding", "migration", "delay", "phase"],
    keywordsRu: ["сроки", "дедлайн", "запуск", "внедрение", "пилот", "онбординг", "миграция", "задержка", "этап"],
  },
  {
    key: "product_requirements",
    name: "Product requirements",
    description:
      "What the client needs from the product: required or missing features, must-haves, feature requests, roadmap questions, feedback on how the product works.",
    keywordsEn: ["feature", "requirement", "need", "must have", "missing", "roadmap", "request", "dashboard", "report", "workflow"],
    keywordsRu: ["функция", "требование", "нужно", "обязательно", "не хватает", "дорожная карта", "отчёт", "доработка"],
  },
  {
    key: "client_problems",
    name: "Problems on the client side",
    description:
      "Problems the client has with the product or service: bugs, outages, slowness, data errors, failed jobs, complaints about quality.",
    keywordsEn: ["bug", "outage", "downtime", "error", "slow", "broken", "fails", "complaint", "issue", "escalation"],
    keywordsRu: ["ошибка", "сбой", "не работает", "медленно", "падает", "жалоба", "проблема", "эскалация"],
  },
  {
    key: "integrations_technical",
    name: "Integrations and technical setup",
    description:
      "How the product connects and runs technically: APIs and their limits, single sign-on, data import and export, connectors, webhooks, hosting, architecture.",
    keywordsEn: ["API", "integration", "SSO", "single sign-on", "export", "import", "webhook", "rate limit", "connector", "hosting"],
    keywordsRu: ["API", "интеграция", "единый вход", "выгрузка", "загрузка", "вебхук", "лимит запросов", "хостинг", "архитектура"],
  },
  {
    key: "security_compliance",
    name: "Security and compliance",
    description:
      "Security, privacy and regulation: GDPR, data residency, audits, certifications, data processing agreements, access control, retention.",
    keywordsEn: ["security", "GDPR", "compliance", "SOC 2", "ISO 27001", "data residency", "DPA", "audit", "encryption", "retention"],
    keywordsRu: ["безопасность", "GDPR", "персональные данные", "соответствие", "аудит", "шифрование", "хранение данных"],
  },
  {
    key: "support_service",
    name: "Support and service",
    description:
      "Support and service levels: response times, SLAs, tickets, account management, training of the client's users.",
    keywordsEn: ["support", "SLA", "response time", "ticket", "account manager", "training", "help desk", "customer success"],
    keywordsRu: ["поддержка", "SLA", "время ответа", "заявка", "аккаунт-менеджер", "обучение"],
  },
  {
    key: "competitors",
    name: "Competitors and alternatives",
    description:
      "Other vendors or options the client considers or uses: comparisons, competing offers, switching from or to another product, building it themselves.",
    keywordsEn: ["competitor", "alternative", "other vendor", "compared to", "switch", "cheaper offer", "in-house"],
    keywordsRu: ["конкурент", "альтернатива", "другой поставщик", "сравнение", "перейти", "своими силами"],
  },
  {
    key: "decision_process",
    name: "Decision and buying process",
    description:
      "Who decides on the client side and how: decision makers, approvals, procurement, legal or security review, sign-off steps.",
    keywordsEn: ["decision", "decide", "approve", "approval", "procurement", "sign-off", "CFO", "legal review", "stakeholder", "board"],
    keywordsRu: ["решение", "решает", "согласование", "закупки", "одобрение", "финдиректор", "юристы"],
  },
  {
    key: "usage_adoption",
    name: "Usage and adoption",
    description:
      "How much and how the client actually uses the product: active users, seats in use, adoption by teams, usage patterns, value they get.",
    keywordsEn: ["usage", "adoption", "active users", "seats used", "logins", "utilisation", "engagement"],
    keywordsRu: ["использование", "активные пользователи", "занятые места", "вовлечённость"],
  },
  {
    key: "churn_risk",
    name: "Risk of leaving",
    description:
      "Signs the client may leave or shrink: threats to cancel, not renewing, downgrading, strong dissatisfaction.",
    keywordsEn: ["cancel", "churn", "leave", "not renew", "downgrade", "terminate", "unhappy"],
    keywordsRu: ["уйти", "отказаться", "не продлим", "расторгнуть", "сократить", "недовольны"],
  },
  {
    key: "expansion",
    name: "Expansion",
    description:
      "Buying more: more seats, new teams or regions, additional products or modules, upgrades.",
    keywordsEn: ["expand", "expansion", "more seats", "upgrade", "add team", "new region", "upsell", "add-on"],
    keywordsRu: ["расширение", "больше мест", "новые команды", "новый модуль", "апгрейд"],
  },

  // ───────── Interviews ─────────
  {
    key: "candidate_experience",
    name: "Candidate experience",
    description:
      "The candidate's background: previous roles and companies, projects, responsibilities, achievements, years of experience.",
    keywordsEn: ["experience", "previous role", "worked at", "project", "years", "responsible for", "led", "built"],
    keywordsRu: ["опыт", "предыдущая работа", "проект", "лет", "отвечал за", "руководил"],
  },
  {
    key: "skills_assessment",
    name: "Skills assessment",
    description:
      "Evaluation of a candidate's skills: answers to technical or case questions, test task results, strengths and weaknesses, interviewers' impressions.",
    keywordsEn: ["skills", "assessment", "strong", "weak", "test task", "coding", "system design", "impression", "concern"],
    keywordsRu: ["навыки", "оценка", "сильный", "слабый", "тестовое задание", "впечатление", "сомнение"],
  },
  {
    key: "compensation",
    name: "Compensation expectations",
    description:
      "Money for a candidate or employee: salary expectations, offers, bonus, equity, benefits.",
    keywordsEn: ["salary", "compensation", "offer", "bonus", "equity", "benefits", "expectations", "gross"],
    keywordsRu: ["зарплата", "оклад", "оффер", "бонус", "опцион", "ожидания", "компенсация"],
  },
  {
    key: "start_availability",
    name: "Start date and availability",
    description:
      "When and how a candidate can start: notice period, start date, relocation, remote or office work, working hours.",
    keywordsEn: ["start date", "notice period", "available", "relocate", "remote", "office", "visa", "part-time"],
    keywordsRu: ["дата выхода", "уведомление", "переезд", "удалённо", "офис", "виза"],
  },
  {
    key: "reasons_for_leaving",
    name: "Reasons for leaving",
    description:
      "Why a person is leaving or left a job: motivation to change, problems at the previous employer.",
    keywordsEn: ["why leaving", "reason", "left because", "looking for", "growth", "burnout"],
    keywordsRu: ["почему уходите", "причина ухода", "ушёл", "ищу", "рост"],
  },
  {
    key: "hiring_decision",
    name: "Hiring decision",
    description:
      "Decisions and recommendations about a candidate: hire, reject, next round, references, offer to be made.",
    keywordsEn: ["hire", "reject", "next round", "move forward", "offer", "references", "recommendation", "no hire"],
    keywordsRu: ["нанять", "отказ", "следующий этап", "двигаемся дальше", "рекомендации", "оффер"],
  },

  // ───────── Internal meetings ─────────
  {
    key: "plans_priorities",
    name: "Plans and priorities",
    description:
      "What the team or company will do and in which order: roadmap, quarterly goals, priorities, scope cuts, deadlines for internal work.",
    keywordsEn: ["plan", "priority", "roadmap", "quarter", "goal", "OKR", "scope", "milestone", "deprioritise"],
    keywordsRu: ["план", "приоритет", "дорожная карта", "квартал", "цель", "объём работ", "веха"],
  },
  {
    key: "people_staffing",
    name: "People and staffing",
    description:
      "Who works on what and team composition: hiring plans, headcount, roles, reorganisations, departures, handovers.",
    keywordsEn: ["headcount", "hire", "hiring plan", "team", "role", "reorg", "leaving", "handover", "staffing"],
    keywordsRu: ["штат", "найм", "команда", "роль", "реорганизация", "увольнение", "передача дел"],
  },
  {
    key: "performance_feedback",
    name: "Performance and feedback",
    description:
      "How people are doing at work: performance reviews, feedback, promotions, underperformance, praise.",
    keywordsEn: ["performance", "review", "feedback", "promotion", "underperforming", "praise", "improvement plan"],
    keywordsRu: ["оценка работы", "ревью", "обратная связь", "повышение", "не справляется", "похвала"],
  },
  {
    key: "incidents_oncall",
    name: "Incidents and on-call",
    description:
      "Our own production incidents and operations: what broke, root cause, postmortems, fixes, on-call rotation.",
    keywordsEn: ["incident", "outage", "postmortem", "root cause", "on-call", "hotfix", "rollback", "alert"],
    keywordsRu: ["инцидент", "авария", "разбор", "причина", "дежурство", "исправление", "откат"],
  },
  {
    key: "company_finance",
    name: "Company finance",
    description:
      "The company's own money: revenue, costs, internal budgets, forecasts, targets, margins, internal pricing strategy.",
    keywordsEn: ["revenue", "costs", "budget", "forecast", "target", "margin", "ARR", "cash", "spend"],
    keywordsRu: ["выручка", "затраты", "бюджет", "прогноз", "план продаж", "маржа", "расходы"],
  },
  {
    key: "strategy",
    name: "Strategy",
    description:
      "Direction of the company: markets, positioning, partnerships, big bets, mergers and acquisitions.",
    keywordsEn: ["strategy", "market", "positioning", "partnership", "acquisition", "vision", "segment"],
    keywordsRu: ["стратегия", "рынок", "позиционирование", "партнёрство", "поглощение", "сегмент"],
  },
  {
    key: "personal",
    name: "Personal matters",
    description:
      "Personal and sensitive matters of a person: health, family, private circumstances, personal plans.",
    keywordsEn: ["personal", "health", "family", "sick", "private", "leave"],
    keywordsRu: ["личное", "здоровье", "семья", "болезнь", "отпуск"],
  },

  // ───────── All meeting types ─────────
  {
    key: "commitments",
    name: "Commitments and next steps",
    description:
      "Someone commits to do something: promises, follow-ups, next steps, who will send what and by when.",
    keywordsEn: ["will send", "follow up", "next step", "by Friday", "I'll check", "we promise", "action item"],
    keywordsRu: ["пришлю", "сделаю", "следующий шаг", "до пятницы", "проверю", "обещаем"],
  },
  {
    key: OTHER_TOPIC,
    name: "Other",
    description:
      "A statement worth listing whose subject fits none of the topics above. Name its subject in a few words in other_note.",
    keywordsEn: [],
    keywordsRu: [],
  },
];

export const TOPIC_KEYS: readonly string[] = TOPICS.map((t) => t.key);
