import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { displayPurl, toPurl } from '../src/core/purl.js';
import { parseSubject } from '../src/core/subject.js';
import { installTargets } from '../src/integrations/commands.js';
import { dotnetDeps, gradleDeps, pomDeps, versionCatalogDeps } from '../src/integrations/manifests.js';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, router } from './helpers.js';

describe('parsing', () => {
  it('nuget and maven inputs, including purls and gradle notation', () => {
    assert.deepEqual(parseSubject('nuget:Newtonsoft.Json@13.0.3'), { ecosystem: 'nuget', name: 'Newtonsoft.Json', version: '13.0.3', input: 'nuget:Newtonsoft.Json@13.0.3' });
    assert.equal(parseSubject('maven:com.google.guava:guava@33.0.0-jre').version, '33.0.0-jre');
    assert.equal(parseSubject('maven:com.google.guava:guava:33.0.0-jre').name, 'com.google.guava:guava');
    assert.equal(parseSubject('pkg:maven/com.google.guava/guava@33.0.0-jre').name, 'com.google.guava:guava');
    assert.throws(() => parseSubject('maven:guava'), /Not a valid maven package name/);
  });

  it('purls round-trip for display', () => {
    const s = parseSubject('maven:com.google.guava:guava@33.0.0-jre');
    assert.equal(toPurl(s), 'pkg:maven/com.google.guava/guava@33.0.0-jre');
    assert.equal(displayPurl(toPurl(s)), 'maven:com.google.guava:guava@33.0.0-jre');
  });
});

describe('.net and java project files', () => {
  it('PackageReference, the <Version> child form, packages.config and central versions', () => {
    const csproj = `<Project><ItemGroup>
      <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />
      <PackageReference Include="Serilog"><Version>4.0.0</Version></PackageReference>
      <PackageReference Include="Polly" Version="[8.0,9.0)" />
      <PackageReference Include="$(SharedLib)" />
      <!-- <PackageReference Include="Commented.Out" /> -->
    </ItemGroup></Project>`;
    assert.deepEqual(dotnetDeps(csproj), ['nuget:Newtonsoft.Json@13.0.3', 'nuget:Serilog@4.0.0', 'nuget:Polly']);
    assert.deepEqual(dotnetDeps('<packages><package id="Dapper" version="2.1.35" targetFramework="net48" /></packages>'), ['nuget:Dapper@2.1.35']);
    assert.deepEqual(dotnetDeps('<Project><ItemGroup><PackageVersion Include="AutoMapper" Version="13.0.1" /></ItemGroup></Project>'), ['nuget:AutoMapper@13.0.1']);
  });

  it('pom.xml: properties filled in, own modules, plugins and system jars skipped', () => {
    const pom = `<project>
      <groupId>com.acme</groupId><artifactId>app</artifactId>
      <properties><guava.version>33.0.0-jre</guava.version></properties>
      <dependencies>
        <dependency><groupId>com.google.guava</groupId><artifactId>guava</artifactId><version>\${guava.version}</version></dependency>
        <dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>[4.0,5.0)</version><scope>test</scope></dependency>
        <dependency><groupId>com.acme</groupId><artifactId>core</artifactId><version>\${project.version}</version></dependency>
        <dependency><groupId>com.oracle</groupId><artifactId>ojdbc</artifactId><scope>system</scope></dependency>
      </dependencies>
      <build><plugins><plugin><dependencies><dependency><groupId>org.ow2.asm</groupId><artifactId>asm</artifactId></dependency></dependencies></plugin></plugins></build>
    </project>`;
    assert.deepEqual(pomDeps(pom), ['maven:com.google.guava:guava@33.0.0-jre', 'maven:junit:junit']);
  });

  it('gradle scripts and version catalogs', () => {
    const kts = 'dependencies {\n  implementation("com.squareup.okhttp3:okhttp:4.12.0")\n  testImplementation(platform("org.junit:junit-bom:5.10.0"))\n  api(project(":core"))\n  implementation(libs.guava)\n}';
    assert.deepEqual(gradleDeps(kts), ['maven:com.squareup.okhttp3:okhttp@4.12.0', 'maven:org.junit:junit-bom@5.10.0']);
    assert.deepEqual(gradleDeps("dependencies { compileOnly 'org.projectlombok:lombok:1.18.30' }"), ['maven:org.projectlombok:lombok@1.18.30']);
    const catalog = '[versions]\nguava = "33.0.0-jre"\n[libraries]\nguava = { module = "com.google.guava:guava", version.ref = "guava" }\nokhttp = "com.squareup.okhttp3:okhttp:4.12.0"\njunit = { group = "junit", name = "junit", version = "4.13.2" }\n';
    assert.deepEqual(versionCatalogDeps(catalog), ['maven:com.google.guava:guava@33.0.0-jre', 'maven:com.squareup.okhttp3:okhttp@4.12.0', 'maven:junit:junit@4.13.2']);
  });

  it('the hook sees dotnet and nuget installs', () => {
    assert.deepEqual(installTargets('dotnet add src/App.csproj package Newtonsoft.Json --version 13.0.3').inputs, ['nuget:Newtonsoft.Json@13.0.3']);
    assert.deepEqual(installTargets('nuget install Serilog -Version 4.0.0 -OutputDirectory packages').inputs, ['nuget:Serilog@4.0.0']);
    assert.deepEqual(installTargets('Install-Package Polly', 'powershell').inputs, ['nuget:Polly']);
  });
});

// --- fake nuget.org: the search route answers by the packageid: terms in the query
type Hit = { id: string; totalDownloads: number; verified?: boolean; owners?: string[] };
function nuget(packages: Record<string, { versions: string[]; repo?: string; hit?: Omit<Hit, 'id'> }>, extra: Record<string, unknown> = {}) {
  const byLower = new Map(Object.entries(packages).map(([id, p]) => [id.toLowerCase(), { id, ...p }]));
  return new FakeHttp((u) => {
    if (u.hostname === 'azuresearch-usnc.nuget.org') {
      const ids = [...(u.searchParams.get('q') ?? '').matchAll(/packageid:(\S+)/g)].map((m) => m[1]!.toLowerCase());
      return { data: ids.flatMap((l) => { const p = byLower.get(l); return p?.hit ? [{ id: p.id, ...p.hit }] : []; }) };
    }
    const flat = /^\/v3-flatcontainer\/([^/]+)\/(?:index\.json|([^/]+)\/[^/]+\.nuspec)$/.exec(u.pathname);
    const p = flat && byLower.get(decodeURIComponent(flat[1]!));
    if (u.hostname === 'api.nuget.org' && p) {
      if (!flat[2]) return { versions: p.versions };
      return `<package><metadata><id>${p.id}</id>${p.repo ? `<repository type="git" url="https://github.com/${p.repo}" />` : ''}</metadata></package>`;
    }
    return router(extra)(u);
  });
}

describe('nuget (fake network)', () => {
  const newtonsoft = { versions: ['12.0.3', '13.0.3', '14.0.1-beta2'], repo: 'JamesNK/Newtonsoft.Json', hit: { totalDownloads: 10e9, verified: true } };

  it('a verified prefix with a matching project file is official', async () => {
    const http = nuget({ 'Newtonsoft.Json': newtonsoft }, { 'raw.githubusercontent.com/jamesnk/newtonsoft.json/HEAD/Src/Newtonsoft.Json/Newtonsoft.Json.csproj': '<Project><PropertyGroup><PackageId>Newtonsoft.Json</PackageId></PropertyGroup></Project>' });
    const v = await createTrueOrigin({ http }).verify('nuget:Newtonsoft.Json');
    assert.equal(v.verdict, 'LIKELY_OFFICIAL');
    assert.equal(v.strength, 'strong');
    assert.match(JSON.stringify(v.evidence), /Published on NuGet \(version \\"13.0.3\\"\)/); // stable over the prerelease
  });

  it('catches a typo with one search request for all candidates', async () => {
    const http = nuget({ 'Newtonsoft.Json': newtonsoft, 'Newtonsoft.Jsonn': { versions: ['1.0.0'], hit: { totalDownloads: 90 } } });
    const v = await createTrueOrigin({ http }).verify('nuget:Newtonsoft.Jsonn');
    assert.equal(v.verdict, 'SUSPICIOUS');
    assert.equal(v.canonical, 'pkg:nuget/Newtonsoft.Json');
  });

  it('missing versions and missing packages', async () => {
    const http = nuget({ 'Newtonsoft.Json': newtonsoft });
    assert.equal((await createTrueOrigin({ http }).verify('nuget:Newtonsoft.Json@99.0.0')).verdict, 'NOT_FOUND');
    assert.equal((await createTrueOrigin({ http }).verify('nuget:Totally.Made.Up')).verdict, 'NOT_FOUND');
  });
});

describe('maven (fake network)', () => {
  const meta = (latest: string, ...versions: string[]) => `<metadata><versioning><latest>${latest}</latest><release>${latest}</release><versions>${versions.map((v) => `<version>${v}</version>`).join('')}</versions></versioning></metadata>`;
  const guava = {
    'repo1.maven.org/maven2/com/google/guava/guava/maven-metadata.xml': meta('33.0.0-jre', '32.1.3-jre', '33.0.0-jre'),
    'api.deps.dev/v3/systems/maven/packages/com.google.guava%3Aguava/versions/33.0.0-jre': { publishedAt: '2024-01-01T00:00:00Z', links: [{ label: 'SOURCE_REPO', url: 'https://github.com/google/guava' }] },
    'api.deps.dev/v3/systems/maven/packages/com.google.guava%3Aguava': { versions: [{ publishedAt: '2010-04-26T00:00:00Z' }] },
  };
  const verify = (routes: Record<string, unknown>, input: string) => createTrueOrigin({ http: new FakeHttp(router(routes)) }).verify(input);

  it("official when the repo's root pom has the same group", async () => {
    const v = await verify({ ...guava, 'raw.githubusercontent.com/google/guava/HEAD/pom.xml': '<project><groupId>com.google.guava</groupId><artifactId>guava-parent</artifactId></project>' }, 'maven:com.google.guava:guava');
    assert.equal(v.verdict, 'LIKELY_OFFICIAL');
  });

  it("reads gradle.properties, but not code that happens to say group = ...", async () => {
    const repo = 'raw.githubusercontent.com/google/guava/HEAD';
    const props = await verify({ ...guava, [`${repo}/gradle.properties`]: 'GROUP=com.google.guava\n' }, 'maven:com.google.guava:guava');
    assert.equal(props.verdict, 'LIKELY_OFFICIAL');
    const code = await verify({ ...guava, [`${repo}/build.gradle`]: 'tasks.register("docs") {\n  group = JavaBasePlugin.DOCUMENTATION_GROUP\n}\n' }, 'maven:com.google.guava:guava');
    assert.notEqual(code.verdict, 'SUSPICIOUS');
    assert.notEqual(code.verdict, 'IMPERSONATION');
  });

  it('missing versions', async () => {
    assert.equal((await verify(guava, 'maven:com.google.guava:guava@99.0')).verdict, 'NOT_FOUND');
  });

  it("falls back to the pom's <scm> when deps.dev doesn't have the version yet, and names non-github sources", async () => {
    const lang = 'repo1.maven.org/maven2/org/apache/commons/commons-lang3';
    const v = await verify(
      {
        [`${lang}/maven-metadata.xml`]: meta('3.22.0', '3.22.0'),
        [`${lang}/3.22.0/commons-lang3-3.22.0.pom`]: '<project><scm><url>https://gitbox.apache.org/repos/asf/commons-lang.git</url></scm></project>',
      },
      'maven:org.apache.commons:commons-lang3',
    );
    assert.ok(v.evidence.some((e) => /not a GitHub repo: "https:\/\/gitbox\.apache\.org/.test(e.detail)));
  });
});

describe('review fixes', () => {
  it('an npm package whose root package.json names it costs one raw fetch, not two', async () => {
    const http = new FakeHttp(router({ 'registry.npmjs.org/axios/latest': { name: 'axios', version: '1.0.0', repository: 'github:axios/axios' }, 'raw.githubusercontent.com/axios/axios/HEAD/package.json': { name: 'axios' } }, { axios: 1e8 }));
    await createTrueOrigin({ http }).verify('axios');
    assert.equal(http.calls.filter((c) => c.includes('raw.githubusercontent.com')).length, 1);
  });

  it('an empty <release> in maven-metadata falls back to <latest>', async () => {
    const http = new FakeHttp(router({ 'repo1.maven.org/maven2/com/acme/lib/maven-metadata.xml': '<metadata><versioning><latest>2.0.0</latest><release></release><versions><version>2.0.0</version></versions></versioning></metadata>' }));
    assert.match(JSON.stringify((await createTrueOrigin({ http }).verify('maven:com.acme:lib')).evidence), /version \\"2\.0\.0\\"/);
  });

  it('a nuget search outage is "can\'t confirm", not a failed check', async () => {
    const http = new FakeHttp((u) => (u.hostname === 'azuresearch-usnc.nuget.org' ? 503 : router({ 'api.nuget.org/v3-flatcontainer/serilog/index.json': { versions: ['4.0.0'] } })(u)));
    assert.equal((await createTrueOrigin({ http }).verify('nuget:Serilog')).verdict, 'UNKNOWN');
  });

  it('a nuget server error on the nuspec fails the check instead of reading as "no source declared"', async () => {
    const http = new FakeHttp((u) => (u.pathname.endsWith('.nuspec') ? 500 : router({ 'api.nuget.org/v3-flatcontainer/serilog/index.json': { versions: ['4.0.0'] } })(u)));
    await assert.rejects(createTrueOrigin({ http }).verify('nuget:Serilog'), /500/);
  });
});
