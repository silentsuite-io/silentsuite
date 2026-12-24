// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;

namespace SilentSuite;

internal static class Numbers
{
    // Null if it is not a number. .NET itself reads only the digits 0 to 9, but the number box also
    // shows and takes those of the user's region, for example in Arabic or Persian.
    public static double? Parse(string typed, CultureInfo culture)
    {
        var plain = string.Concat(typed.Select(c => char.IsDigit(c) ? (char)('0' + (int)char.GetNumericValue(c)) : c));
        return double.TryParse(plain, NumberStyles.Number, culture, out var number) ? number : null;
    }
}
