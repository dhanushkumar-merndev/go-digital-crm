-- One dealership must never read another's data. As one user (-v who=<email or anon>) this reads every
-- table by another dealership's ids and calls every public function with them, all rolled back.
-- READ and LEAK rows are failures. Run through tests/sql/cross-tenant-attack.sh.
\set ON_ERROR_STOP on
begin; set local lock_timeout='1s'; set local client_min_messages=error;
create temp table own as select id from public.organizations where name='Go Digital Demo Motors (Test Only)';
create temp table foe as select o.id from public.organizations o where o.id<>(select id from own) and exists(select 1 from public.bookings b where b.organization_id=o.id) order by (select count(*) from public.bookings b where b.organization_id=o.id) desc limit 1;
-- foreign sample ids per table
create temp table samp(t text primary key, ids uuid[]);
do $$ declare r record; a uuid[]; begin
 for r in select c.table_name t from information_schema.columns c join information_schema.tables x using(table_schema,table_name) where c.table_schema='public' and x.table_type='BASE TABLE' and c.column_name='organization_id' and exists(select 1 from information_schema.columns i where i.table_schema='public' and i.table_name=c.table_name and i.column_name='id' and i.data_type='uuid') loop
  execute format('select array_agg(id) from (select id from public.%I where organization_id<>(select id from own) and organization_id is not null order by (organization_id=(select id from foe)) desc limit 25) s',r.t) into a;
  if a is not null then insert into samp values(r.t,a); end if; end loop; end $$;
insert into samp select 'organizations',array[(select id from foe)] on conflict do nothing;
insert into samp select 'profiles',(select array_agg(id) from (select p.id from public.profiles p where p.organization_id=(select id from foe) limit 25) s) on conflict (t) do update set ids=excluded.ids;
grant select on samp,own,foe to authenticated, anon;
create temp table res(role text, kind text, what text, detail text); grant all on res to authenticated, anon;
create function pg_temp.act(e text) returns void language plpgsql as $$ declare u uuid; sid uuid:=gen_random_uuid(); begin select id into u from public.profiles where email=e; insert into auth.sessions(id,user_id,aal,created_at,updated_at) values(sid,u,'aal2',now(),now()); perform set_config('request.jwt.claims',json_build_object('sub',u,'role','authenticated','aal','aal2','session_id',sid)::text,true); end $$;
create function pg_temp.lit(n text, ty text) returns text language plpgsql as $$
declare base text; tb text; begin
 if ty='uuid' then base:=regexp_replace(regexp_replace(n,'^(target|p|new|expected|requested|source|destination)_',''),'_id$','');
  if base ~ 'request$|idempotency|^request' and base !~ 'stock_request|support' then return quote_literal(gen_random_uuid())||'::uuid'; end if;
  if base ~ 'user|owner|assignee|consultant|telecaller|manager|approver|profile' then tb:='profiles'; end if;
  if base in ('org','organization','tenant') then tb:='organizations'; end if;
  if tb is null then select t into tb from samp where t in (base,base||'s',base||'es',regexp_replace(base,'y$','ies'),'stock_'||base||'s','lead_'||base||'s','user_'||base||'s','finance_'||base||'s','marketing_'||base||'s','accessory_'||base||'s') order by length(t) limit 1; end if;
  if base in ('connection','account') then tb:='connected_accounts'; end if;
  if base='case' then tb:='finance_cases'; end if;
  return coalesce((select quote_literal(ids[1])||'::uuid' from samp where t=tb), quote_literal((select ids[1] from samp where t='leads'))||'::uuid');
 elsif ty='uuid[]' then return format('array[%s]',pg_temp.lit(regexp_replace(n,'_ids$','_id'),'uuid'));
 elsif ty ~ 'int|numeric|double|real' then return '1::'||ty;
 elsif ty='boolean' then return 'true';
 elsif ty ~ 'json' then return '''{}''::'||ty;
 elsif ty ~ 'timestamp|date|time' then return 'now()::'||ty;
 elsif ty='text' or ty ~ 'char' then return '''Security test reason''::text';
 elsif ty ~ '\[\]$' then return '''{}''::'||ty;
 else return 'null::'||ty; end if; end $$;
create function pg_temp.sweep(label text) returns void language plpgsql as $$
declare r record; n int; q text; args text; out text; cur text; calls int:=0; idlist text[];
begin
 for r in select * from samp where t not in ('organizations') loop
  begin execute format('select count(*) from public.%I where id=any($1)',r.t) into n using r.ids;
   if n>0 then insert into res values(label,'READ',r.t,n||' foreign rows'); end if;
  exception when others then null; end; end loop;
 select array_agg(x::text) into idlist from (select unnest(ids[1:3]) x from samp) s;
 for r in select p.oid,p.proname,p.proargnames nm,p.pronargs na,p.pronargdefaults nd,p.proargtypes ty,p.provolatile v from pg_proc p left join pg_depend d on d.objid=p.oid and d.deptype='e'
   where p.pronamespace='public'::regnamespace and p.prokind='f' and d.objid is null and p.prorettype<>'trigger'::regtype and p.pronargs>0 and has_function_privilege(current_user,p.oid,'execute') order by proname loop
  if not exists(select 1 from unnest(r.ty::oid[]) t where t in ('uuid'::regtype,'uuid[]'::regtype)) then continue; end if;
  select string_agg(format('%I => %s',r.nm[i],pg_temp.lit(r.nm[i],format_type(r.ty[i-1],null))),', ') into args
   from generate_series(1,r.na) i where i<=r.na-r.nd or r.ty[i-1] in ('uuid'::regtype,'uuid[]'::regtype);
  q:=format('select left(coalesce(jsonb_agg(to_jsonb(x))::text,''''),200000) from public.%I(%s) x',r.proname,args); calls:=calls+1;
  begin set local statement_timeout='4s'; execute q into out;
   cur:=null; select i into cur from unnest(idlist) i where position(i in out)>0 and position(i in args)=0 limit 1;
   if r.v='v' then raise exception 'ROLLME:%',left(out,160); end if;
   if cur is not null then insert into res values(label,'LEAK',r.proname,left(out,160)); end if;
   if out !~ '^\[?(null|false|\{\}|\[\])?\]?$' and out<>'' then insert into res values(label,'answer',r.proname,left(out,160)); end if;
  exception when others then
   if sqlerrm like 'ROLLME:%' then insert into res values(label,'WRITE',r.proname,substr(sqlerrm,8)); 
   elsif sqlstate in ('XX000','42702','42703','42883','42P01','21000','22P02','42804','P0004','2201W') then insert into res values(label,'BROKEN',r.proname,sqlstate||' '||left(sqlerrm,140));
   elsif sqlstate='57014' then insert into res values(label,'SLOW',r.proname,'over 4s'); end if; end;
 end loop;
 insert into res values(label,'calls','functions called',calls::text);
end $$;
select case when :'who'='anon' then set_config('request.jwt.claims','{"role":"anon"}',true) else (select pg_temp.act(:'who'))::text end;
select case when :'who'='anon' then 'anon' else 'authenticated' end as r \gset
grant execute on all functions in schema pg_temp to :r;
set local role :r;
select pg_temp.sweep(:'who');
reset role;
\copy res to pstdout with (format csv)
rollback;
