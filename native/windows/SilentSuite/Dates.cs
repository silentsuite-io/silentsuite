// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

internal static class Dates
{
    public static CivilDate ToCivil(this DateOnly date) => new(date.Year, date.Month, date.Day);

    public static DateOnly ToDate(this CivilDate date) => new(date.Year, date.Month, date.Day);

    public static TimeOnly ToTime(this CivilDateTime time) => new(time.Hour, time.Minute);
}
