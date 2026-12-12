import sys, os, json, re, hashlib, pathlib, zipfile, tarfile, stat, posixpath, subprocess, shutil
ROOT = pathlib.Path(sys.argv[1]).resolve()
SHA = sys.argv[2]
if not re.fullmatch(r'[a-f0-9]{40}', SHA): raise ValueError('Expected a full lowercase commit SHA')
SCRIPT_DIRECTORY = pathlib.Path(__file__).resolve().parent
if ROOT == SCRIPT_DIRECTORY or ROOT in SCRIPT_DIRECTORY.parents or SCRIPT_DIRECTORY in ROOT.parents: raise ValueError('Scripts must stay outside artifact directories')
checks = []

def digest(file):
    h = hashlib.sha256()
    with open(file, 'rb') as stream:
        for chunk in iter(lambda: stream.read(1024*1024), b''): h.update(chunk)
    return h.hexdigest()

def safe_name(name, rootdot=False):
    if rootdot and name in ('.', './'): return '.'
    if rootdot and name.startswith('./'): name=name[2:]
    if not name or name.startswith('/') or '\\' in name or ':' in name or any(ord(c)<32 or ord(c)==127 for c in name): raise ValueError('Unsafe archive path')
    parts=name.rstrip('/').split('/')
    if any(p in ('', '.', '..') for p in parts): raise ValueError('Unsafe archive components')
    return '/'.join(parts)

def validate_members(members):
    names={}
    for name, kind, link in members:
        if name == '.': continue
        key=name.casefold()
        if key in names: raise ValueError('Duplicate archive entry')
        names[key]=kind
        if kind not in ('file','dir','symlink'): raise ValueError('Special archive member')
        if link is not None:
            if link.startswith('/') or '\\' in link or ':' in link or any(ord(c)<32 for c in link): raise ValueError('Unsafe symlink')
            dest=posixpath.normpath(posixpath.join(posixpath.dirname(name), link))
            if dest == '..' or dest.startswith('../'): raise ValueError('Escaping symlink')
    for name, kind, link in members:
        for parent in pathlib.PurePosixPath(name).parents:
            if names.get(str(parent).casefold()) == 'symlink': raise ValueError('Archive writes through symlink')

for artifact in sorted((ROOT/'downloads-verified').iterdir()):
    if not artifact.is_dir() or artifact.is_symlink(): raise ValueError('Unexpected artifact')
    sums=list(artifact.rglob('SHA256SUMS'))
    if len(sums)!=1: raise ValueError('Expected one checksum file')
    package=sums[0].parent
    entries=[]
    for line in sums[0].read_text().strip().splitlines():
        match=re.fullmatch(r'([a-f0-9]{64})  (?:\./)?([A-Za-z0-9_.-]+)',line)
        if not match: raise ValueError('Invalid checksum entry')
        file=package/match[2]
        if not file.is_file() or file.is_symlink() or digest(file)!=match[1]: raise ValueError('Checksum mismatch')
        entries.append({'file':str(file), 'sha256':match[1]})
    checks.append({'artifact':artifact.name,'checksums':entries})
    if 'web-linux' in artifact.name:
        manifest=json.loads((package/'manifest.json').read_text())
        if manifest['revision'] != SHA or manifest['dirty'] is not False or manifest['platform'] != 'linux/amd64' or manifest['published'] is not False: raise ValueError('Invalid CI manifest')
        if set(e['file'].rsplit('/',1)[-1] for e in entries) != {'manifest.json','ai-notes-web-image.tar','ai-notes-web-static.tar.gz'}: raise ValueError('Incomplete Web checksums')
        for name in ('ai-notes-web-static.tar.gz', 'ai-notes-web-image.tar'):
            dest=ROOT/('extract-'+name.replace('.','-'))
            dest.mkdir()
            with tarfile.open(package/name) as archive:
                members=[]
                total_size=0
                for item in archive:
                    total_size += item.size
                    if len(members) >= 100000 or total_size > 32 * 1024**3: raise ValueError('TAR exceeds extraction limits')
                    member=safe_name(item.name, True)
                    kind='dir' if item.isdir() else 'file' if item.isfile() else 'special'
                    members.append((member,kind,None))
                validate_members(members)
                for item in archive.getmembers():
                    member=safe_name(item.name, True)
                    if member == '.': continue
                    target=dest/member
                    if item.isdir():
                        target.mkdir(parents=True,exist_ok=True)
                    else:
                        target.parent.mkdir(parents=True,exist_ok=True)
                        with archive.extractfile(item) as source, open(target,'xb') as output:
                            shutil.copyfileobj(source,output)
                        target.chmod(0o755 if item.mode & 0o111 else 0o644)
            checks.append({'archive':name,'safeExtraction':str(dest),'members':len(members)})
        checks.append({'manifest':manifest,'artifactPath':str(package)})
    else:
        archives=list(package.glob('*.zip'))
        if len(archives)!=1 or len(entries)!=1 or pathlib.Path(entries[0]['file']) != archives[0]: raise ValueError('Expected one checksummed desktop zip')
        dest=ROOT/('extract-'+archives[0].stem)
        dest.mkdir()
        with zipfile.ZipFile(archives[0]) as archive:
            members=[]
            items=archive.infolist()
            if len(items) > 100000 or sum(item.file_size for item in items) > 16 * 1024**3: raise ValueError('ZIP exceeds extraction limits')
            for item in items:
                if item.orig_filename != item.filename: raise ValueError('Special ZIP path encoding')
                name=safe_name(item.filename)
                mode=item.external_attr>>16
                kind='dir' if item.is_dir() else 'symlink' if stat.S_ISLNK(mode) else 'file' if stat.S_IFMT(mode) in (0,stat.S_IFREG) else 'special'
                if kind == 'symlink' and item.file_size > 4096: raise ValueError('Oversized symlink')
                link=archive.read(item).decode('utf8') if kind=='symlink' else None
                members.append((name,kind,link))
            validate_members(members)
        subprocess.run(['ditto','-x','-k',str(archives[0]),str(dest)],check=True,timeout=180)
        for directory, dirs, files in os.walk(dest,followlinks=False):
            for name in dirs+files:
                entry=pathlib.Path(directory)/name
                if entry.is_symlink() and not entry.resolve().is_relative_to(dest): raise ValueError('Extracted symlink escaped')
        checks.append({'archive':archives[0].name,'safeExtraction':str(dest),'members':len(members)})
(ROOT/'artifact-report.json').write_text(json.dumps({'passed':True,'headSHA':SHA,'checks':checks},indent=2))
print(json.dumps({'passed':True,'checks':len(checks),'report':str(ROOT/'artifact-report.json')}))
