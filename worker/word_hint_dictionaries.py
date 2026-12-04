"""Which word-hint dictionary a translation request uses.

The runtime default is config['gloss_dictionary'], set with manage.py word-hints.
A request may instead name another dictionary from models.json that is installed
under the runtime's models/dictionaries directory, or 'none' for no hints. Only
dictionaries whose extraction marker matches the catalog are accepted.
"""
from pathlib import Path

from assets import catalog, verify_dictionary

NONE = 'none'


def root(config):
    if config.get('gloss_dictionaries_root'):
        return Path(config['gloss_dictionaries_root'])
    if config.get('gloss_dictionary_dir'):
        return Path(config['gloss_dictionary_dir']).parent
    return None


def _entry(dictionary_id):
    return next((e for e in catalog().get('dictionaries', []) if e['id'] == dictionary_id), None)


def listing(config):
    """Catalog dictionaries with their installation state and the runtime default."""
    base = root(config)
    return {'default': config.get('gloss_dictionary') or '', 'dictionaries': [
        {'id': entry['id'], 'name': entry['name'], 'scope': entry['scope'],
         'installed': bool(base) and verify_dictionary(base/entry['id'], entry)}
        for entry in catalog().get('dictionaries', [])]}


def resolve(choice):
    """Normalise a request value: '' for no hints, or the id of a catalog dictionary."""
    if choice == NONE:
        return ''
    if not isinstance(choice, str) or _entry(choice) is None:
        raise ValueError('語の手掛かりの辞書の指定が不正です。')
    return choice


def directory(dictionary_id, config):
    """Installed directory of a dictionary, or '' when it is missing or does not match the catalog."""
    entry, base = _entry(dictionary_id), root(config)
    if not dictionary_id or entry is None or base is None or not verify_dictionary(base/dictionary_id, entry):
        return ''
    return str(base/dictionary_id)
