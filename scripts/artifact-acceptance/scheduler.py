from concurrent.futures import ThreadPoolExecutor


def accept_artifacts(artifacts, prepare, runtime, max_workers=3):
    def accept(item):
        stage = 'validation'
        try:
            prepared = prepare(item)
            stage = 'runtime'
            result = runtime(item, prepared)
            return {'artifact': item['name'], 'passed': result['passed'] is True, 'prepared': prepared, 'runtime': result}
        except Exception as error:
            return {'artifact': item['name'], 'passed': False, 'failure': {'stage': stage, 'type': type(error).__name__, 'message': str(error)[:500]}}

    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        return list(pool.map(accept, artifacts))
