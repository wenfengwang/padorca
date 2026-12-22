// Fixed program in the Linux sandbox. Hold directory descriptors across checks and mutations;
// the SDK's recursive delete and replacing write cannot enforce a checked tree or no-clobber.
export const program = String.raw`
import contextlib, ctypes, json, os, re, shutil, stat, subprocess, sys, tempfile

p = json.load(sys.stdin)
op = p['operation']
blocked = set(p['blocked'])
reserved = set(p['reserved'])
root = os.stat('.')
if os.getcwd() != p['root']:
    sys.exit(10)

class Protected(Exception): pass


def validate(path):
    if (len(path) > 4096 or path.count('/') >= 96 or path in blocked
        or re.search(r'[\x00-\x1f\x7f-\x9f\ud800-\udfff\\]|^[a-zA-Z]:|://', path)):
        raise Protected
    for part in path.lower().split('/'):
        if part in reserved or part in ('', '.', '..') or part.startswith('.padorca-copy-'):
            raise Protected


def info(parent, name):
    s = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if s.st_dev != root.st_dev or not (stat.S_ISDIR(s.st_mode) or (stat.S_ISREG(s.st_mode) and s.st_nlink == 1)):
        raise Protected
    return s


@contextlib.contextmanager
def directory(parent, name):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if os.fstat(fd).st_dev != root.st_dev:
            raise Protected
        def exists(marker):
            try:
                os.stat(marker, dir_fd=fd, follow_symlinks=False)
                return True
            except FileNotFoundError:
                return False
        if exists('.git') or exists('.jj') or all(exists(x) for x in ('HEAD', 'objects', 'refs')):
            raise Protected
        yield fd
    finally:
        os.close(fd)


@contextlib.contextmanager
def target(path):
    validate(path)
    with contextlib.ExitStack() as stack:
        parent = None
        parts = path.split('/')
        for i, part in enumerate(parts[:-1]):
            if '/'.join(parts[:i+1]) in blocked:
                raise Protected
            parent = stack.enter_context(directory(parent, part))
        yield parent, parts[-1]


def fingerprint(s):
    return (s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_ctime_ns)


def checked_file(parent, name, expected):
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
    if fingerprint(os.fstat(fd)) != fingerprint(expected):
        os.close(fd)
        raise Protected
    return os.fdopen(fd, 'rb')


count = size = 0

def snapshot(parent, name, path):
    global count, size
    validate(path)
    s = info(parent, name)
    if op != 'copy' and not s.st_mode & 0o222:
        raise Protected
    count += 1
    size += s.st_size
    if count > 50000 or (op == 'copy' and size > 256 * 1024 * 1024):
        sys.exit(13)
    children = {}
    if stat.S_ISDIR(s.st_mode):
        with directory(parent, name) as fd, os.scandir(fd) as entries:
            for entry in entries:
                children[entry.name] = snapshot(fd, entry.name, path + '/' + entry.name)
    return s, children


def apply(parent, name, tree, dest=None):
    s, children = tree
    if fingerprint(info(parent, name)) != fingerprint(s):
        raise Protected
    if stat.S_ISDIR(s.st_mode):
        if dest:
            os.mkdir(dest, 0o700)
        with directory(parent, name) as fd:
            if fingerprint(os.fstat(fd)) != fingerprint(s):
                raise Protected
            for child, subtree in children.items():
                apply(fd, child, subtree, os.path.join(dest, child) if dest else None)
        if not dest:
            os.rmdir(name, dir_fd=parent)
    elif dest:
        with checked_file(parent, name, s) as src, open(dest, 'xb') as out:
            shutil.copyfileobj(src, out)
            if fingerprint(os.fstat(src.fileno())) != fingerprint(s):
                raise Protected
    else:
        os.unlink(name, dir_fd=parent)
    if dest:
        os.chmod(dest, s.st_mode & 0o777, follow_symlinks=False)


def publish(parent, name, out, leaf):
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(parent if parent is not None else -100, os.fsencode(name),
              out if out is not None else -100, os.fsencode(leaf), 1) != 0:
        raise OSError(ctypes.get_errno(), 'renameat2')


def mutate():
    src = p['source']
    with target(src) as (parent, name):
        if op == 'createDir':
            return os.mkdir(name, dir_fd=parent)
        if op == 'createFile':
            return os.close(os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o666, dir_fd=parent))
        if op == 'inspect':
            try:
                s = info(parent, name)
            except FileNotFoundError:
                print('null')
                sys.exit(0)
            if stat.S_ISDIR(s.st_mode):
                with directory(parent, name): pass
            return s
        tree = snapshot(parent, name, src)
        if op == 'delete':
            if stat.S_ISDIR(tree[0].st_mode) != p['recursive']:
                sys.exit(14)
            return apply(parent, name, tree)
        dest = p['destination']
        if dest == src or dest.startswith(src + '/'):
            raise Protected
        with target(dest) as (out, leaf):
            try:
                os.stat(leaf, dir_fd=out, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise FileExistsError
            if op == 'rename':
                if fingerprint(info(parent, name)) != fingerprint(tree[0]):
                    raise Protected
                return publish(parent, name, out, leaf)
            if op != 'copy':
                raise Protected
            base = '.' if out is None else '/proc/self/fd/' + str(out)
            with tempfile.TemporaryDirectory(dir=base, prefix='.padorca-copy-') as tmp:
                stage = os.path.join(tmp, 'entry')
                apply(parent, name, tree, stage)
                publish(None, stage, out, leaf)


def candidates():
    args = ['/usr/bin/rg', '--no-config', '--files', '--null', '--hidden', '--threads=1',
            '--no-ignore-parent', '--no-ignore-global', '--no-ignore-exclude', '--one-file-system']
    if p.get('includeIgnored'):
        args.append('--no-ignore-vcs')
    args.extend('--glob=' + glob for glob in p['globs'])
    args.extend('--glob=!' + part for part in reserved)
    with subprocess.Popen(args + ['--', '.'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as rg:
        pending = b''
        while chunk := rg.stdout.read(32768):
            *names, pending = (pending + chunk).split(b'\0')
            for name in names:
                yield os.fsdecode(name.removeprefix(b'./'))
        if pending or rg.wait() not in (0, 1):
            sys.exit(15)


remaining = 1000000

def emit(line):
    global remaining
    remaining -= len(line) + 1
    if remaining < 0:
        sys.exit(16)
    sys.stdout.buffer.write(line + b'\n')


def matches(files):
    args = ['/usr/bin/rg', '--no-config', '--json', '--no-mmap', '--threads=1', *p['flags'], '--', p['query']]
    paths = {'/proc/self/fd/' + str(f.fileno()): name for name, f in files.items()}
    with subprocess.Popen(args + (list(paths) or ['-']), pass_fds=[f.fileno() for f in files.values()],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL) as rg:
        while line := rg.stdout.readline(1000001):
            if not line.endswith(b'\n'):
                sys.exit(16)
            msg = json.loads(line)
            if msg['type'] == 'match':
                path = msg['data']['path']
                path['text'] = paths[path['text']]
                emit(json.dumps(msg, ensure_ascii=False, separators=(',', ':')).encode())
                p['maxResults'] -= len(msg['data']['submatches'])
                if p['maxResults'] <= 0:
                    sys.exit(16)
        if rg.wait() not in (0, 1):
            sys.exit(15)


def search():
    files = {}
    with contextlib.ExitStack() as batch:
        for i, path in enumerate(candidates()):
            if i >= 50000:
                sys.exit(16)
            try:
                with target(path) as (parent, name):
                    s = info(parent, name)
                    if not stat.S_ISREG(s.st_mode):
                        continue
                    if op == 'list':
                        emit(json.dumps(path, ensure_ascii=False).encode())
                    elif s.st_size <= 5 * 1024 * 1024:
                        f = batch.enter_context(checked_file(parent, name, s))
                        if b'\0' not in os.pread(f.fileno(), 8192, 0):
                            files[path] = f
                        else:
                            f.close()
            except (Protected, OSError):
                continue
            if len(files) >= 192:
                matches(files)
                batch.close()
                files.clear()
        if op == 'search' and (files or remaining == 1000000):
            matches(files)


try:
    if op in ('search', 'list'):
        search()
    else:
        s = root if op == 'inspect' and p['source'] == '.' else mutate()
        if op == 'inspect':
            print(json.dumps(dict(isDirectory=stat.S_ISDIR(s.st_mode), size=s.st_size,
                                  mtime=s.st_mtime_ns // 1000000, ctime=s.st_ctime_ns // 1000000,
                                  writable=bool(s.st_mode & 0o222))))
except FileNotFoundError:
    sys.exit(11)
except FileExistsError:
    sys.exit(12)
except Protected:
    sys.exit(10)
`
