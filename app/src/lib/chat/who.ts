// Who a participant or speaker is, from the recording's participant identified
// by email. Shared by the chat (archive.ts) and fragment headers (search/fragments.ts).

/**
 * "employee", "former employee", "client: Acme" (a CRM contact or an email on
 * the client's domain), "candidate", or "unknown" (no email, or an email linked
 * to no one; never guessed from the name).
 */
export function whoOf(r: {
  is_employee: boolean;
  employee_left: boolean;
  company: string | null;
  is_candidate: boolean;
}): string {
  const parts: string[] = [];
  if (r.is_employee) parts.push(r.employee_left ? "former employee" : "employee");
  if (r.company) parts.push(`client: ${r.company}`);
  if (r.is_candidate) parts.push("candidate");
  return parts.length ? parts.join(" and ") : "unknown";
}
