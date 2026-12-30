// Generic request, money and date helpers shared by the controllers.
// No business rules live here: only formatting, parsing and response helpers.

const toDebtorId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const serverError = (res, err) => {
  console.error(err);
  res.status(500).json({ error: 'Server error. Please try again.' });
};

// True when the value is a real YYYY-MM-DD calendar date.
const isDateString = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

// MySQL DECIMAL columns arrive as strings, so normalise before doing maths.
const toAmount = (v) => {
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};

// Day-of-month that actually exists in the given month (e.g. 31 -> 28/29/30).
const dueDateInMonth = (year, month, day) => {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(Math.max(1, day), lastDay));
};

// Local YYYY-MM-DD (toISOString would shift the date in UTC+ timezones).
const formatDate = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Today's calendar date (YYYY-MM-DD) for MyDebt users. The hosted server runs
// in UTC, 8 hours behind Malaysia, so "today" must be worked out in the users'
// time zone; otherwise today's date counts as "the future" from midnight to 8am.
const APP_TIME_ZONE = process.env.APP_TIME_ZONE || 'Asia/Kuala_Lumpur';
const todayInAppTimeZone = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

// Parses a MySQL DATE/DATETIME value as a local calendar day, without UTC shifts.
const parseLocalDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }
  const text = String(value).slice(0, 10);
  const [year, month, day] = text.split('-').map(Number);
  if (!year || !month || !day) return null;
  return new Date(year, month - 1, day);
};

const addMonths = (date, months) =>
  new Date(date.getFullYear(), date.getMonth() + months, date.getDate());

const firstDueDateFor = (start, dueDay) => {
  let due = dueDateInMonth(start.getFullYear(), start.getMonth(), dueDay);
  if (due < start) due = dueDateInMonth(start.getFullYear(), start.getMonth() + 1, dueDay);
  return due;
};

// Counts instalments whose due date has already passed. A due date today is
// treated as the current instalment, not as an already-paid one.
const countElapsedInstallments = (start, dueDay, duration, today) => {
  let due = firstDueDateFor(start, dueDay);
  let count = 0;
  while (count < duration && due < today) {
    count += 1;
    due = dueDateInMonth(due.getFullYear(), due.getMonth() + 1, dueDay);
  }
  return count;
};

const round2 = (n) => Math.round(n * 100) / 100;

// Date a debt really starts: the later of its start date and the day the row
// was created, so a debt never shows due dates before it existed.
const effectiveStartDate = (startDate, createdAt) => {
  const start = parseLocalDate(startDate);
  const added = parseLocalDate(createdAt);
  if (start && added) return start > added ? start : added;
  return start || added;
};

module.exports = {
  toDebtorId,
  serverError,
  isDateString,
  todayInAppTimeZone,
  toAmount,
  dueDateInMonth,
  formatDate,
  parseLocalDate,
  addMonths,
  firstDueDateFor,
  countElapsedInstallments,
  round2,
  effectiveStartDate,
};
