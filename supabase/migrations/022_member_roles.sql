-- Member roles. Existing users stay owner. Unknown role = owner, so this cannot lock the owner out.
-- Restrictive policies are only on payroll tables.

create or replace function public.current_org_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when auth.uid() is null then 'owner'
    else coalesce(
      (
        select case
          when m.role in ('owner', 'clerk', 'accountant') then m.role
          else 'owner'
        end
        from public.profiles p
        join public.org_members m on m.org_id = p.org_id and m.user_id = p.id
        where p.id = auth.uid()
        limit 1
      ),
      'owner'
    )
  end;
$$;

revoke all on function public.current_org_role() from public;
grant execute on function public.current_org_role() to authenticated;

create or replace function public.set_org_member_role(member_email text, new_role text)
returns text
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  uid uuid := auth.uid();
  owner_org uuid;
  target uuid;
  email_norm text := lower(trim(coalesce(member_email, '')));
begin
  if uid is null then
    raise exception 'Pehle login karein';
  end if;
  if new_role not in ('clerk', 'accountant', 'owner') then
    raise exception 'Role sirf clerk, accountant, ya owner ho sakta hai';
  end if;
  if email_norm = '' then
    raise exception 'Email likho';
  end if;

  select p.org_id into owner_org
  from public.profiles p
  join public.org_members m on m.org_id = p.org_id and m.user_id = uid
  where p.id = uid and coalesce(m.role, 'owner') = 'owner';

  if owner_org is null then
    raise exception 'Sirf owner role de sakta hai';
  end if;

  select u.id into target from auth.users u where lower(u.email) = email_norm;
  if target is null then
    raise exception 'Is email se account nahi. Employee se pehle Sign up karwao, phir yahan role do.';
  end if;

  if target = uid and new_role <> 'owner' then
    raise exception 'Apna role owner se hata nahi sakte';
  end if;

  insert into public.org_members (org_id, user_id, role)
  values (owner_org, target, new_role)
  on conflict (org_id, user_id) do update set role = excluded.role;

  insert into public.profiles (id, org_id, display_name)
  values (target, owner_org, split_part(email_norm, '@', 1))
  on conflict (id) do update set org_id = excluded.org_id;

  return new_role;
end;
$$;

revoke all on function public.set_org_member_role(text, text) from public;
grant execute on function public.set_org_member_role(text, text) to authenticated;

create or replace function public.list_org_members()
returns table(email text, role text)
language sql
stable
security definer
set search_path = public, auth
as $$
  select u.email::text, coalesce(m.role, 'owner')
  from public.org_members m
  join auth.users u on u.id = m.user_id
  where m.org_id = (
    select p.org_id
    from public.profiles p
    join public.org_members om on om.org_id = p.org_id and om.user_id = auth.uid()
    where p.id = auth.uid() and coalesce(om.role, 'owner') = 'owner'
    limit 1
  )
  order by u.email;
$$;

revoke all on function public.list_org_members() from public;
grant execute on function public.list_org_members() to authenticated;

drop policy if exists "payroll_owner_only" on staff;
drop policy if exists "payroll_owner_only" on staff_advances;
drop policy if exists "payroll_owner_only" on payroll_runs;

create policy "payroll_owner_only" on staff
  as restrictive
  for all
  using (public.current_org_role() = 'owner')
  with check (public.current_org_role() = 'owner');

create policy "payroll_owner_only" on staff_advances
  as restrictive
  for all
  using (public.current_org_role() = 'owner')
  with check (public.current_org_role() = 'owner');

create policy "payroll_owner_only" on payroll_runs
  as restrictive
  for all
  using (public.current_org_role() = 'owner')
  with check (public.current_org_role() = 'owner');
