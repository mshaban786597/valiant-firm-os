/**
 * The AI team: who is on it and what each one is allowed to do. Pure, so the
 * page and the tests can read it without a database.
 *
 * One rule covers the whole team: an agent may read the tool's data, write
 * analysis, drafts, tasks and alerts inside the tool, and tell the owner.
 * Nothing it writes goes to a client, a prospect or a website on its own;
 * that always waits for a person in Review & Approvals.
 */

export type AgentId =
  | "seo_analyst"
  | "team_lead"
  | "account_manager"
  | "report_writer"
  | "sales_agent"
  | "researcher"
  | "email_writer"
  | "site_technician"
  | "content_planner"
  | "client_health"
  | "task_checker"
  | "assistant";

export interface TeamAgent {
  id: AgentId;
  name: string;
  /** One line: the job. */
  role: string;
  /** What it reads. */
  reads: string;
  /** What it produces inside the tool. */
  produces: string;
  /** When it works. */
  schedule: string;
  /** How it reaches its conclusions: Claude, fixed rules, or which part is which. */
  how: string;
  /** What still needs a person. */
  needsYou: string;
}

export const TEAM: TeamAgent[] = [
  {
    id: "seo_analyst",
    name: "SEO Analyst",
    role: "Reads each client's search and traffic numbers every week and says what changed and what to do about it.",
    reads: "Search Console (clicks, impressions, queries, daily positions), Analytics, open site issues, open SEO tasks",
    produces: "A weekly analysis per client, up to two SEO tasks in Delivery, a message on the alert channels",
    schedule: "Once a week per client, one client per scheduler tick",
    how: "Claude writes the analysis from the stored numbers. Built-in rules write a plainer one when Claude is not connected.",
    needsYou: "Check a task before anyone acts on it. Nothing is changed on a website.",
  },
  {
    id: "team_lead",
    name: "Team Lead",
    role: "Looks every morning for work that is stuck: late tasks, tasks nobody picked up, approvals and reports waiting.",
    reads: "Tasks, approvals, report drafts, leads",
    produces: "A list of what is stuck, used by the daily brief",
    schedule: "Every day from 04:00 UTC",
    how: "Fixed rules, no model: a task is late when its due date has passed, stale after 14 days untouched in the backlog, and so on.",
    needsYou: "Decide or reassign what it lists.",
  },
  {
    id: "account_manager",
    name: "Account Manager",
    role: "Writes the owner's morning brief: what happened yesterday and which decisions are waiting.",
    reads: "Site issues, the Team Lead's list, traffic per client, new leads, the other agents' work",
    produces: "The daily brief, sent to the alert channels",
    schedule: "Every day from 04:00 UTC, after the Team Lead",
    how: "Claude writes the brief from the morning's facts. Built-in rules write a plainer one when Claude is not connected.",
    needsYou: "Nothing: it only reports.",
  },
  {
    id: "report_writer",
    name: "Report Writer",
    role: "Drafts each client's monthly report from measured numbers and writes its summary.",
    reads: "Analytics and Search Console for the calendar month, completed tasks, resolved incidents",
    produces: "A draft report with a summary, and a message when it is ready",
    schedule: "From the 3rd of each month, one client per scheduler tick",
    how: "The numbers are read from Google and the tool's own records. Claude writes the summary.",
    needsYou: "Read the draft and send it yourself. A draft is never sent to a client.",
  },
  {
    id: "sales_agent",
    name: "Sales Agent",
    role: "Finds local businesses that rank low in Google for the searches you save, and adds each as a lead with where it ranked.",
    reads: "Saved searches, Google's results for them, the business's home page",
    produces: "New leads with their Google position and contact email, handed to the Researcher",
    schedule: "Daily at 13:30 UTC; each saved search at most once a week. Also when you tell the Assistant to find prospects",
    how: "A search and fixed rules: page 2 to 5 of Google, no directories, no business you already have. Claude scores a lead when you ask.",
    needsYou: "Save the searches worth running. It contacts nobody.",
  },
  {
    id: "researcher",
    name: "Researcher",
    role: "Reviews each prospect's website the way a consultant would before a first call: ranking, speed, SEO, design, what stops visitors from calling, and how to reach the business.",
    reads: "The prospect's public pages (home, contact, about, services), Google's own page test, pictures of the site on a desktop and a phone, its Google position",
    produces: "A review on the lead: the problems that cost the business most with what each was measured from, a design verdict, the site's strengths, contact details it publishes, and the best opening for a conversation",
    schedule: "One lead about every 15 minutes until every lead with a website has a review, and at once when you ask",
    how: "Code measures (page source, Google's page test, search position). Claude looks at the pictures to judge the design and decides which problems matter most. Every problem must point at something measured or visible; an owner is named only when the site names them.",
    needsYou: "Read the review before you rely on it: the design verdict is a judgement by eye. Nothing is sent to the business.",
  },
  {
    id: "email_writer",
    name: "Email Writer",
    role: "Writes each prospect its own first email and two follow-ups from the Researcher's review, as a copywriter with ten years of outreach to local business owners would.",
    reads: "The Researcher's review of that one business, and nothing else",
    produces: "A draft in Review & Approvals with a note saying why it opens the way it does and which measured facts it rests on",
    schedule: "Right after a lead's review, when the lead has an email address, and at once when you ask",
    how: "Claude writes; code checks: every number must be in the review, no promises of results, no sales phrases, the right length. A draft that fails twice is replaced by the plain template and marked as such.",
    needsYou: "Approve every email yourself. It never sends: sending is switched off until you turn it on.",
  },
  {
    id: "site_technician",
    name: "Site Technician",
    role: "Writes a note for every open website issue: the likely cause, how to confirm it and how to fix it.",
    reads: "The issue, the check that found it and that check's latest results, other issues open on the same site",
    produces: "A note added to the issue's Investigate task in Delivery, and a line in the issue's history",
    schedule: "Once an issue has stayed open two hours (a critical one after 30 minutes, ahead of all other work)",
    how: "Claude writes the note from what the monitoring check recorded. It has not opened the site, so every cause is a likely one with a step to confirm it.",
    needsYou: "Someone still does the fix. Nothing is changed on a website.",
  },
  {
    id: "content_planner",
    name: "Content Planner",
    role: "Turns each client's highest-impression search queries into a content plan: up to five options to pick from, most impressions first.",
    reads: "28 days of Search Console queries and pages, the client's services and locations, content already planned or turned down",
    produces: "A weekly content plan per client on this page. An option you add goes to the Content Pipeline with a writing task in Delivery",
    schedule: "Once a week per client",
    how: "Claude groups the queries into topics and outlines each. A topic is kept only when its keyword is in the stored queries. Without Claude the built-in rules list the top queries with their numbers.",
    needsYou: "Pick the options to write, or turn them down. Nothing is published.",
  },
  {
    id: "client_health",
    name: "Client Health",
    role: "Checks every client once a week for the measured signs of a client at risk: late work, old issues, overdue invoices, reports not sent, a fall in traffic.",
    reads: "Tasks, website issues, invoices, monthly reports, search clicks and website visits",
    produces: "A level per client (Fine, Watch, At risk) with its reasons, a check-in task for a client at risk, a message when the level changes",
    schedule: "Once a week per client",
    how: "Fixed rules set the level, so you can predict it. Claude only writes the wording. How the client feels is not measured.",
    needsYou: "Decide what to do about a client at risk. The client's status is not changed for you.",
  },
  {
    id: "task_checker",
    name: "Task Checker",
    role: "Checks whether a task that came from a website check is really done: closes it when the check passes, opens it again when you marked it done but the check still fails.",
    reads: "Tasks, the website issues behind them, and the checks' latest results",
    produces: "Closed tasks, reopened tasks with the reason, and a message when it did either",
    schedule: "Every scheduler tick (15 minutes)",
    how: "Fixed rules, no model: the check itself is the evidence. A recovered issue must stay recovered two hours before its task is closed.",
    needsYou: "Tasks that did not come from a check (an SEO review, a report) cannot be checked by a machine: mark those done yourself.",
  },
  {
    id: "assistant",
    name: "Assistant",
    role: "Answers your questions about what is in the tool, typed or spoken, in English or Urdu, sends you reports as PDF or Excel, and does what you tell it inside the tool: a payment, a task, a lead, a task done, a yes or no to a waiting item, an outreach draft, a content idea.",
    reads: "The same facts as the daily brief, plus every client's numbers and health level, open tasks, approvals, report drafts, site issues, leads and the other agents' latest work",
    produces: "An answer anywhere in the app (read aloud when you used the microphone) or a reply in Telegram; report files to your Telegram or alerts inbox; in the app, whatever you confirmed",
    schedule: "Whenever you ask, up to 100 questions a day",
    how: "Claude answers from the tool's data as it is at that moment. Without Claude it can only give the main counts.",
    needsYou: "It shows what it understood before saving anything, and saves only when you confirm. It approves one named item at a time, and never an outreach email while outreach sending is switched on. It does not email clients or prospects.",
  },
];

export function teamAgent(id: string): TeamAgent | undefined {
  return TEAM.find((a) => a.id === id);
}
