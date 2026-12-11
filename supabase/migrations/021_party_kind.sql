-- Party kind travels with the party so another device does not prefix M/S on a person.

alter table parties
  add column if not exists party_kind text;

comment on column parties.party_kind is 'firm (M/S prefix) or individual (no M/S)';
