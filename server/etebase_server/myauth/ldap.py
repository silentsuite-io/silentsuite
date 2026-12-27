import logging

import ldap
import ldap.filter
from django.conf import settings
from django.core.exceptions import PermissionDenied as DjangoPermissionDenied
from django.utils import timezone
from fastapi import Depends

from etebase_server.django.utils import CallbackContext
from etebase_server.fastapi.dependencies import get_authenticated_user
from etebase_server.fastapi.exceptions import PermissionDenied as FastAPIPermissionDenied
from etebase_server.myauth.models import UserType, get_typed_user_model

User = get_typed_user_model()

# Seconds to wait for the directory to accept a connection, and again for each of its answers.
# python-ldap waits forever by default, which would hold a request thread per lookup.
LDAP_TIMEOUT = 10


def ldap_setting(name, default):
    """Wrapper around django.conf.settings"""
    return getattr(settings, f"LDAP_{name}", default)


class LDAPConnection:
    __instance__ = None
    __user_cache = {}  # Username -> Valid until

    @staticmethod
    def get_instance():
        """To get a Singleton"""
        if not LDAPConnection.__instance__:
            LDAPConnection.__instance__ = LDAPConnection()
        return LDAPConnection.__instance__

    def __init__(self):
        # Cache some settings
        self.__LDAP_FILTER = ldap_setting("FILTER", "")
        self.__LDAP_SEARCH_BASE = ldap_setting("SEARCH_BASE", "")

        # The time a cache entry is valid (in hours). Empty when it is not configured.
        cache_ttl = ldap_setting("CACHE_TTL", "")
        try:
            self.__LDAP_CACHE_TTL = 1 if cache_ttl == "" else int(cache_ttl)
        except ValueError:
            logging.error("Invalid value for cache_ttl. Defaulting to 1 hour")
            self.__LDAP_CACHE_TTL = 1

    @staticmethod
    def __connect():
        """Connect only for a lookup, so a cached user needs no round trip to the directory."""
        password = ldap_setting("BIND_PW", "")
        if not password:
            pw_file = ldap_setting("BIND_PW_FILE", "")
            if pw_file:
                with open(pw_file, "r") as f:
                    password = f.read().replace("\n", "")

        connection = ldap.initialize(ldap_setting("SERVER", ""))
        # libldap applies the first to connecting, python-ldap the second to waiting for a result.
        connection.network_timeout = LDAP_TIMEOUT
        connection.timeout = LDAP_TIMEOUT
        try:
            connection.simple_bind_s(ldap_setting("BIND_DN", ""), password)
        except ldap.LDAPError as err:
            logging.error(f"LDAP Error occurring during bind: {err}")
            raise
        return connection

    def __is_cache_valid(self, username):
        """Returns True if the cache entry is still valid. Returns False otherwise."""
        valid_until = self.__user_cache.get(username)
        return valid_until is not None and timezone.now() <= valid_until

    def __remove_cache(self, username):
        # Another thread may have removed the same expired entry.
        self.__user_cache.pop(username, None)

    def has_user(self, username):
        """
        Since we don't care about the password and so authentication
        another way, all we care about is whether the user exists.
        """
        if self.__is_cache_valid(username):
            return True
        self.__remove_cache(username)

        connection = self.__connect()
        filterstr = self.__LDAP_FILTER.replace("%s", ldap.filter.escape_filter_chars(username))
        try:
            result = connection.search_s(self.__LDAP_SEARCH_BASE, ldap.SCOPE_SUBTREE, filterstr=filterstr)
        except ldap.NO_RESULTS_RETURNED:
            # We handle the specific error first and the the generic error, as
            # we may expect ldap.NO_RESULTS_RETURNED, but not any other error
            return False
        except ldap.LDAPError as err:
            # An unreachable directory says nothing about the user, so do not report them as absent.
            logging.error(f"Error occurred while performing an LDAP query: {err}")
            raise

        if len(result) == 1:
            self.__user_cache[username] = timezone.now() + timezone.timedelta(hours=self.__LDAP_CACHE_TTL)
            return True
        return False


def is_user_in_ldap(user: UserType = Depends(get_authenticated_user)):
    if not LDAPConnection.get_instance().has_user(user.username):
        raise FastAPIPermissionDenied(detail="User not in LDAP directory.")


# Needs only the user, so an open WebSocket can repeat it without an HTTP request.
is_user_in_ldap.recheck_on_websocket = True


def create_user(context: CallbackContext, *args, **kwargs):
    """
    A create_user function which first checks if the user already exists in the
    configured LDAP directory.
    """
    if not LDAPConnection.get_instance().has_user(kwargs["username"]):
        raise DjangoPermissionDenied("User not in the LDAP directory.")
    return User.objects.create_user(*args, **kwargs)
