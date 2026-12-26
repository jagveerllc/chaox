using Jagveer.Platform.Runtime;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Tests.TestSupport;

/// <summary>The addresses of an Accounts at <c>account.example.com</c>.</summary>
public static class TestAccounts
{
    public static AccountLinks Links { get; } =
        new(Options.Create(new AccountsOptions { Url = "https://account.example.com" }), new AppInstance("chaox", "https://chaox.example.com"));
}
