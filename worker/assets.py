"""Explicit model acquisition. No network activity on module activation or worker start."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import urllib.request
from model_storage import check_runtime_models

MANIFEST = Path(__file__).with_name('models.json')


def catalog():
    return json.loads(MANIFEST.read_text())


def model_entry(model_id):
    for entry in catalog()['llm']:
        if entry['id'] == model_id:
            return entry
    raise ValueError(f'Unknown model: {model_id}')


def verify(file, entry):
    if not file.is_file() or file.stat().st_size != entry['size_bytes']:
        return False
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest() == entry['sha256']


def acquire(file, entry):
    if verify(file, entry):
        print(f'Verified: {file.name}', flush=True)
        return
    if file.exists():
        raise ValueError(f'Existing file does not match manifest; move it aside first: {file}')
    file.parent.mkdir(parents=True, exist_ok=True)
    temp = file.with_suffix(file.suffix + '.partial')
    print(f'Download {file.name}: {entry["size_bytes"] / 1e9:.2f} GB, {entry["license"]}\n{entry["license_url"]}', flush=True)
    # Incomplete downloads are never treated as a usable model.
    with urllib.request.urlopen(entry['url'], timeout=120) as response, temp.open('wb') as output:
        shutil.copyfileobj(response, output, 1024 * 1024)
    if not verify(temp, entry):
        raise ValueError(f'Download failed size/SHA-256 check: {temp}')
    os.replace(temp, file)
    print(f'Verified: {file.name}', flush=True)


def dictionary_entry(dictionary_id):
    for entry in catalog().get('dictionaries', []):
        if entry['id'] == dictionary_id:
            return entry
    raise ValueError(f'Unknown dictionary: {dictionary_id}')


def dictionary_dir(runtime, entry):
    return Path(runtime)/'models'/'dictionaries'/entry['id']


def verify_dictionary(directory, entry):
    """An extracted dictionary is valid when its marker names the verified archive."""
    marker = directory/'.source.json'
    try:
        source = json.loads(marker.read_text())
    except (OSError, ValueError):
        return False
    return source.get('sha256') == entry['sha256'] and all((directory/name).is_file() for name in entry['files'])


def acquire_dictionary(runtime, entry):
    import zipfile
    target = dictionary_dir(runtime, entry)
    if verify_dictionary(target, entry):
        print(f'Verified: {entry["id"]}', flush=True)
        return
    if target.exists():
        raise ValueError(f'Existing directory does not match manifest; move it aside first: {target}')
    archive = target.parent/entry['filename']
    acquire(archive, entry)
    staging = target.with_name(target.name + '.partial')
    if staging.exists():
        shutil.rmtree(staging)
    with zipfile.ZipFile(archive) as bundle:
        names = bundle.namelist()
        # Only plain top-level files are accepted; no paths, links or directories.
        if any('/' in name or '\\' in name or name.startswith('.') for name in names) or not set(entry['files']) <= set(names):
            raise ValueError(f'Unexpected archive layout: {archive}')
        staging.mkdir(parents=True)
        for name in names:
            with bundle.open(name) as source, (staging/name).open('wb') as output:
                shutil.copyfileobj(source, output, 1024 * 1024)
    (staging/'.source.json').write_text(json.dumps({'id': entry['id'], 'sha256': entry['sha256'], 'url': entry['url'],
                                                   'license': entry['license']}, ensure_ascii=False) + '\n')
    os.replace(staging, target)
    archive.unlink()
    print(f'Installed: {entry["id"]} ({entry["license"]}, {entry["attribution"]})', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['list', 'fetch', 'verify'])
    parser.add_argument('--runtime', type=Path)
    parser.add_argument('--model', help='Explicit LLM selection; see list')
    parser.add_argument('--ocr', action='store_true', help='Select the two NDL OCR models')
    parser.add_argument('--dictionary', help='Optional UniDic dictionary for word hints; see list')
    args = parser.parse_args()
    if args.action == 'list':
        print(MANIFEST.read_text())
        return
    if not args.runtime or not (args.model or args.ocr or args.dictionary):
        parser.error('--runtime and --model, --ocr and/or --dictionary are required')
    if args.dictionary:
        entry = dictionary_entry(args.dictionary)
        check_runtime_models(args.runtime, writable=args.action == 'fetch')
        if args.action == 'fetch':
            acquire_dictionary(args.runtime, entry)
        elif not verify_dictionary(dictionary_dir(args.runtime, entry), entry):
            raise ValueError(f'Missing or invalid dictionary: {entry["id"]}')
        else:
            print(f'Verified: {entry["id"]}')
        if not (args.model or args.ocr):
            return
    check_runtime_models(args.runtime, writable=args.action == 'fetch')
    entries = []
    if args.ocr:
        entries += [(args.runtime/'models/ndl'/entry['filename'], entry) for entry in catalog()['ocr']]
    if args.model:
        entry = model_entry(args.model)
        entries.append((args.runtime/'models'/entry['filename'], entry))
    for file, entry in entries:
        if args.action == 'fetch':
            acquire(file, entry)
        elif not verify(file, entry):
            raise ValueError(f'Missing or invalid model: {file}')
        else:
            print(f'Verified: {file.name}')


if __name__ == '__main__':
    main()
