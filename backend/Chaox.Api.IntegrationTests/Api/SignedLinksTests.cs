using Chaox.Api.Endpoints;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.Security;
using FluentAssertions;
using Jagveer.Platform.Runtime;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Options;
using Xunit;

namespace Chaox.Api.IntegrationTests.Api;

/// <summary>Links that work without signing in: 15 minutes, for exactly the address they were made for.</summary>
public class SignedLinksTests
{
    private readonly MutableTime _time = new(DateTimeOffset.FromUnixTimeSeconds(1_800_000_000));

    [Fact]
    public void ALink_OpensItsAddressFor15Minutes()
    {
        var links = Links("the-first-signing-secret-0123456789");

        var link = links.Create("/api/runs/1/files/frames/000000.cxf.gz");

        link.Should().MatchRegex(@"^https://chaox\.example\.com/api/runs/1/files/frames/000000\.cxf\.gz\?exp=1800000900&sig=[A-Za-z0-9_-]+$");
        links.Accept(Request(link)).Should().BeTrue();
        _time.Now += TimeSpan.FromMinutes(15);
        FluentActions.Invoking(() => links.Accept(Request(link))).Should().Throw<InvalidLinkException>();
    }

    [Fact]
    public void AChangedAddress_OrAnotherSecret_IsRefused()
    {
        var links = Links("the-first-signing-secret-0123456789");
        var link = links.Create("/api/simulations/1/data/my%20cities.csv?version=1&sha256=ab");

        links.Accept(Request(link)).Should().BeTrue();
        foreach (var changed in new[]
        {
            link.Replace("version=1", "version=2"),
            link.Replace("cities", "towns"),
            link.Replace("exp=1800000900", "exp=1800009999"),
            link.Replace("&exp=", "&extra=1&exp="),
            link + "&version=2",
            link[..link.IndexOf("&sig=", StringComparison.Ordinal)],
            link[..link.IndexOf("exp=", StringComparison.Ordinal)] + link[link.IndexOf("sig=", StringComparison.Ordinal)..],
        })
            FluentActions.Invoking(() => links.Accept(Request(changed))).Should().Throw<InvalidLinkException>(changed);
        FluentActions.Invoking(() => Links("the-second-signing-secret-0123456789").Accept(Request(link))).Should().Throw<InvalidLinkException>();
    }

    [Fact]
    public void ARequestWithoutASignature_IsAnOrdinaryOne() =>
        Links("the-first-signing-secret-0123456789").Accept(Request("https://chaox.example.com/api/runs/1/files/run.json")).Should().BeFalse();

    private SignedLinks Links(string secret) => new(
        new AppSecret(Options.Create(new AppSecretOptions { SigningSecret = secret })), new AppInstance("chaox", "https://chaox.example.com"), _time);

    private static HttpRequest Request(string link)
    {
        var uri = new Uri(link);
        var request = new DefaultHttpContext().Request;
        request.Path = PathString.FromUriComponent(uri);
        request.QueryString = QueryString.FromUriComponent(uri);
        return request;
    }
}
