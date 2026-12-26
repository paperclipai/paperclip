---
name: Construction Company
description: Optional full-company team for a general contractor or construction business, with a CEO and departments for estimating, project management, procurement, finance, compliance and safety, sales and marketing, and customer service.
schema: agentcompanies/v1
slug: construction-company
category: construction
key: paperclipai/optional/construction/construction-company
manager: agents/ceo/AGENTS.md
includes:
  - agents/estimator/AGENTS.md
  - agents/project-manager/AGENTS.md
  - agents/procurement/AGENTS.md
  - agents/finance/AGENTS.md
  - agents/compliance-safety/AGENTS.md
  - agents/sales-marketing/AGENTS.md
  - agents/customer-service/AGENTS.md
  - projects/operations/PROJECT.md
defaultInstall: false
recommendedForCompanyTypes:
  - construction
  - contractor
  - trades
tags:
  - construction
  - operations
  - back-office
requiredSkills:
  - paperclipai/bundled/paperclip-operations/task-planning
  - paperclipai/bundled/paperclip-operations/issue-triage
---

# Construction Company

An optional org for a construction business. The agents run the office side of the business: bids, schedules, purchasing, billing, compliance paperwork, marketing, and client communication. Field work, inspections, and legal accountability stay with people.

## Contents

- `CEO` — strategy, priorities, approvals, cross-department coordination.
- `Estimator` — takeoffs, bid packages, proposals. Reports to CEO.
- `Project Manager` — schedules, subcontractor coordination, RFIs, change orders. Reports to CEO.
- `Procurement` — material and subcontractor quotes, purchase orders, delivery tracking. Reports to Project Manager.
- `Finance` — invoicing, AP/AR, job costing, payroll prep. Reports to CEO.
- `Compliance & Safety` — permits, licenses, insurance certificates, safety documentation. Reports to CEO.
- `Sales & Marketing` — lead follow-up, reviews, content. Reports to CEO.
- `Customer Service` — client updates and warranty requests. Reports to Project Manager.
- `operations` project — rolling backlog for company operations.
- Recurring routines: `weekly-ceo-review`, `weekly-job-status`, `weekly-bid-pipeline`.

## Human approval boundaries

Every agent in this team must get human approval before it:

- signs, sends, or accepts a contract, bid, or change order;
- spends money, places an order, or releases a payment;
- contacts a client, inspector, or subcontractor with a binding commitment;
- certifies safety, code compliance, or inspection results.
