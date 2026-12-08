"""Application errors shared by domain policies, services, and adapters."""


class DomainError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


class ProviderError(Exception):
    def __init__(self, code: str, message: str, outcome_unknown: bool = False):
        super().__init__(message)
        self.code = code
        self.outcomeUnknown = outcome_unknown
        self.outcome_unknown = outcome_unknown
