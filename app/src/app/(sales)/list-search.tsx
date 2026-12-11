"use client";

// Customers and Meetings lists: a search field in the top bar and a table.
// Rows are rendered on the server; the search filters them in the browser
// by each row's text (all words must match).

import { Fragment, useState, type ReactNode } from "react";
import { Search } from "lucide-react";

import { Icon } from "@/app/icons";

const SearchIcon = () => <Icon icon={Search} size={20} className="icon" />;

export function SearchField({
  label,
  placeholder,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  placeholder: string;
  value?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="search">
      <span className="visually-hidden">{label}</span>
      <SearchIcon />
      <input
        type="search"
        placeholder={placeholder}
        autoComplete="off"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange?.(e.target.value)}
      />
    </label>
  );
}

/** A table row and the text it is searched by. */
export type SearchableRow = { key: string | number; text: string; row: ReactNode };

export function ListWithSearch({
  className,
  searchLabel,
  placeholder,
  head,
  rows,
  emptyText,
}: {
  className: string;
  searchLabel: string;
  placeholder: string;
  /** colgroup, thead, caption. */
  head: ReactNode;
  rows: SearchableRow[];
  emptyText: string;
}) {
  const [query, setQuery] = useState("");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = words.length ? rows.filter((r) => words.every((w) => r.text.toLowerCase().includes(w))) : rows;
  const columns = 5;
  return (
    <div className={`page page-list ${className}`}>
      <header className="pagebar">
        <SearchField label={searchLabel} placeholder={placeholder} value={query} onChange={setQuery} />
      </header>
      <div className="table-wrap">
        <table>
          {head}
          <tbody>
            {shown.map((r) => (
              <Fragment key={r.key}>{r.row}</Fragment>
            ))}
            {shown.length === 0 && (
              <tr className="empty-row">
                <td colSpan={columns}>{emptyText}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
