-- Disposable test stack only: the API roles/default grants used by Supabase.
create role anon nologin;

create role authenticated nologin;

create role service_role nologin bypassrls;

create role authenticator login noinherit password 'disposable-api-only';

create schema extensions;

grant anon,
authenticated,
service_role to authenticator;

grant usage on schema public to anon,
authenticated,
service_role;

alter default privileges in schema public
grant all on tables to anon,
authenticated,
service_role;

alter default privileges in schema public
grant all on sequences to anon,
authenticated,
service_role;

alter default privileges in schema public
grant all on functions to anon,
authenticated,
service_role;

-- Exercise composition with a pre-existing pre-request hook.
create schema test_support;

create function test_support.previous_hook () returns void language sql as $$
  select set_config('test.previous_hook', 'called', true);
$$;

grant usage on schema test_support to anon,
authenticated,
service_role;

grant
execute on function test_support.previous_hook () to anon,
authenticated,
service_role;

alter role authenticator
set
  pgrst.db_pre_request = 'test_support.previous_hook';
