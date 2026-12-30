-- Opening balance on a party. Null means none. Existing parties stay unchanged.
alter table parties
  add column if not exists opening_receivable numeric,
  add column if not exists opening_payable numeric,
  add column if not exists opening_date date;

comment on column parties.opening_receivable is 'Customer dues before the first bill stored in the app';
comment on column parties.opening_payable is 'Vendor dues before the first purchase stored in the app';
