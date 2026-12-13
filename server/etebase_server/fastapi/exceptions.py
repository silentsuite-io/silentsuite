import typing as t

from django.core.exceptions import ValidationError as DjangoValidationError
from fastapi import HTTPException, status
from pydantic import BaseModel


class HttpErrorField(BaseModel):
    field: str
    code: str
    detail: str

    class Config:
        from_attributes = True


class HttpErrorOut(BaseModel):
    code: str
    detail: str
    errors: t.Optional[t.List[HttpErrorField]]

    class Config:
        from_attributes = True


class CustomHttpException(HTTPException):
    def __init__(self, code: str, detail: str, status_code: int = status.HTTP_400_BAD_REQUEST):
        self.code = code
        self.headers: t.Optional[t.Dict[str, str]] = None
        super().__init__(status_code, detail)

    @property
    def as_dict(self) -> dict:
        return {"code": self.code, "detail": self.detail}


class AuthenticationFailed(CustomHttpException):
    def __init__(
        self,
        code="authentication_failed",
        detail: str = "Incorrect authentication credentials.",
        status_code: int = status.HTTP_401_UNAUTHORIZED,
    ):
        super().__init__(code=code, detail=detail, status_code=status_code)


class NotAuthenticated(CustomHttpException):
    def __init__(
        self,
        code="not_authenticated",
        detail: str = "Authentication credentials were not provided.",
        status_code: int = status.HTTP_401_UNAUTHORIZED,
    ):
        super().__init__(code=code, detail=detail, status_code=status_code)


class PermissionDenied(CustomHttpException):
    def __init__(
        self,
        code="permission_denied",
        detail: str = "You do not have permission to perform this action.",
        status_code: int = status.HTTP_403_FORBIDDEN,
    ):
        super().__init__(code=code, detail=detail, status_code=status_code)


class NotSupported(CustomHttpException):
    def __init__(
        self,
        code="not_implemented",
        detail: str = "This server's configuration does not support this request.",
        status_code: int = status.HTTP_501_NOT_IMPLEMENTED,
    ):
        super().__init__(code=code, detail=detail, status_code=status_code)


class HttpError(CustomHttpException):
    def __init__(
        self,
        code: str,
        detail: str,
        status_code: int = status.HTTP_400_BAD_REQUEST,
        errors: t.Optional[t.List["HttpError"]] = None,
    ):
        self.errors = errors
        super().__init__(code=code or "generic_error", detail=detail, status_code=status_code)

    @property
    def as_dict(self) -> dict:
        return HttpErrorOut(code=self.code, errors=self.errors, detail=self.detail).dict()


class ValidationError(HttpError):
    def __init__(
        self,
        code: str,
        detail: str,
        status_code: int = status.HTTP_400_BAD_REQUEST,
        errors: t.Optional[t.List["HttpError"]] = None,
        field: t.Optional[str] = None,
    ):
        self.field = field
        super().__init__(code=code, detail=detail, errors=errors, status_code=status_code)


def flatten_errors(field_name: str, errors) -> t.List[HttpError]:
    ret: t.List[HttpError] = []
    if isinstance(errors, dict):
        for error_key in errors:
            error = errors[error_key]
            ret.extend(flatten_errors("{}.{}".format(field_name, error_key), error))
    else:
        for error in errors:
            if error.messages:
                message = error.messages[0]
            else:
                message = str(error)
            ret.append(ValidationError(code=error.code or "validation_error", detail=message, field=field_name))
    return ret


def transform_validation_error(prefix: str, err: DjangoValidationError):
    if hasattr(err, "error_dict"):
        errors = flatten_errors(prefix, err.error_dict)
    elif not hasattr(err, "message"):
        errors = flatten_errors(prefix, err.error_list)
    else:
        raise HttpError(err.code or "validation_error", err.message)
    raise HttpError(code="field_errors", detail="Field validations failed.", errors=errors)


class MfaRequired(HttpError):
    """Password proof succeeded, but the account requires a second factor.

    The pending token is a bearer secret for exactly one short-lived
    continuation.  It is never an API credential and is never accepted by the
    normal token authentication dependency.
    """

    def __init__(self, mfa_token: str, methods: t.List[str]):
        self.mfa_token = mfa_token
        self.methods = methods
        super().__init__(
            "mfa_required",
            "A second factor is required to complete sign-in.",
            status.HTTP_401_UNAUTHORIZED,
        )
        self.headers = {"Cache-Control": "no-store"}

    @property
    def as_dict(self) -> dict:
        ret = super().as_dict
        ret["mfaToken"] = self.mfa_token
        ret["methods"] = self.methods
        return ret


class MfaStepUpRequired(HttpError):
    """A sensitive authenticated action needs a current second factor.

    Unlike :class:`MfaRequired` this is not a login continuation: the caller
    already holds a session and must sign a new challenge that carries the
    factor value.  No pending token is issued.
    """

    def __init__(self, methods: t.List[str]):
        self.methods = methods
        super().__init__(
            "mfa_required",
            "A second factor is required for this action.",
            status.HTTP_401_UNAUTHORIZED,
        )
        self.headers = {"Cache-Control": "no-store"}

    @property
    def as_dict(self) -> dict:
        ret = super().as_dict
        ret["methods"] = self.methods
        return ret


class MfaInvalidCode(HttpError):
    def __init__(self):
        super().__init__(
            "mfa_invalid_code",
            "The second factor could not be verified.",
            status.HTTP_401_UNAUTHORIZED,
        )
        self.headers = {"Cache-Control": "no-store"}


class MfaChallengeExpired(HttpError):
    def __init__(self):
        super().__init__(
            "mfa_challenge_expired",
            "The second-factor challenge has expired. Start sign-in again.",
            status.HTTP_401_UNAUTHORIZED,
        )
        self.headers = {"Cache-Control": "no-store"}


class MfaTooManyAttempts(HttpError):
    def __init__(self, retry_after: int):
        super().__init__(
            "mfa_too_many_attempts",
            "Too many second-factor attempts. Try again later.",
            status.HTTP_429_TOO_MANY_REQUESTS,
        )
        self.headers = {"Cache-Control": "no-store", "Retry-After": str(max(1, retry_after))}


class MfaUnavailable(HttpError):
    def __init__(self):
        super().__init__(
            "mfa_unavailable",
            "Second-factor authentication is temporarily unavailable on this server.",
            status.HTTP_503_SERVICE_UNAVAILABLE,
        )
        self.headers = {"Cache-Control": "no-store"}


class MfaAlreadyEnabled(HttpError):
    def __init__(self):
        super().__init__("mfa_already_enabled", "MFA is already enabled for this account.", status.HTTP_409_CONFLICT)


class MfaNotEnabled(HttpError):
    def __init__(self):
        super().__init__("mfa_not_enabled", "MFA is not enabled for this account.", status.HTTP_400_BAD_REQUEST)


class MfaEnrollmentExpired(HttpError):
    def __init__(self):
        super().__init__(
            "mfa_enrollment_expired",
            "This MFA enrollment has expired. Start enrollment again.",
            status.HTTP_400_BAD_REQUEST,
        )


class MfaDisabled(HttpError):
    def __init__(self):
        super().__init__(
            "mfa_enrollment_disabled",
            "MFA enrollment is not enabled on this server.",
            status.HTTP_403_FORBIDDEN,
        )
