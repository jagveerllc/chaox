using Chaox.Domain.Usage;
using Xunit;

namespace Chaox.Application.Tests.Runs;

/// <summary>
/// <see cref="RunLlmUsage"/>: batches are admitted only within what is held, the usage closes only once nothing is in
/// flight (or what is is stale), and its quantity is shared out over the blocks in order.
/// </summary>
public sealed class RunLlmUsageTests
{
    private static RunLlmUsage Usage() => new(Guid.NewGuid(), Guid.NewGuid());

    [Fact]
    public void ABatchIsAdmittedOnlyWithinTheHeldTokens()
    {
        var usage = Usage();
        Assert.Equal(100, usage.Shortfall(100));
        Assert.False(usage.Admit(2, 100));

        Assert.True(usage.AddBlock("res-1", 150));
        Assert.True(usage.Admit(2, 100));
        Assert.Equal(2, usage.Calls);
        Assert.Equal(50, usage.Shortfall(100));
        Assert.Equal(1000 - 100, usage.TokensLeft(1000));

        usage.Complete(100, 30, 20);
        Assert.Equal(0, usage.PendingTokens);
        Assert.Equal(50, usage.UsedTokens);
        Assert.Equal(0, usage.Shortfall(100));
    }

    [Fact]
    public void ABatchOfAModelWithAMultiplier_CountsItsChargedTokens()
    {
        var usage = Usage();
        usage.AddBlock("res-1", 1000);
        Assert.True(usage.Admit(1, 300));

        usage.Complete(300, 40, 10, chargedTokens: 150);
        Assert.Equal(40, usage.InputTokens);
        Assert.Equal(10, usage.OutputTokens);
        Assert.Equal(150, usage.ChargedTokens);
        Assert.Equal(150, usage.UsedTokens);
        Assert.Equal(1000 - 150, usage.TokensLeft(1000));

        usage.Complete(0, 7, 3);
        Assert.Equal(160, usage.UsedTokens);
        Assert.True(usage.Close(DateTime.UtcNow.AddMinutes(-10)));
        Assert.Equal(160, usage.Quantity);
    }

    [Fact]
    public void ItClosesOnlyWithNothingInFlight_AndThenAdmitsNothing()
    {
        var usage = Usage();
        usage.AddBlock("res-1", 1000);
        usage.Admit(1, 100);

        Assert.False(usage.Close(DateTime.UtcNow.AddMinutes(-10)), "a batch is in flight");
        usage.Complete(100, 7, 3);
        Assert.True(usage.Close(DateTime.UtcNow.AddMinutes(-10)));
        Assert.Equal(10, usage.Quantity);
        Assert.False(usage.Admit(1, 1));
        Assert.False(usage.AddBlock("res-2", 10));
        Assert.False(usage.Close(DateTime.UtcNow), "only once");
        Assert.True(usage.MarkSettled());
        Assert.False(usage.MarkSettled());
    }

    [Fact]
    public void AStaleBatchIsFree()
    {
        var usage = Usage();
        usage.AddBlock("res", 1000);
        usage.Admit(1, 300);
        usage.Complete(300, 7, 3);
        usage.Admit(1, 300);

        Assert.True(usage.Close(DateTime.UtcNow.AddMinutes(1)), "admitted before the stale cutoff");
        Assert.Equal(10, usage.Quantity);
        Assert.Equal(0, usage.PendingTokens);
    }

    [Theory]
    [InlineData(new long[] { 300, 300 }, 195, new long[] { 195, 0 })]
    [InlineData(new long[] { 100, 100, 100 }, 250, new long[] { 100, 100, 50 })]
    [InlineData(new long[] { 100, 100 }, 260, new long[] { 100, 160 })]
    [InlineData(new long[] { 100 }, 0, new long[] { 0 })]
    public void TheQuantityIsSharedOverTheBlocksInOrder(long[] blocks, long used, long[] shares)
    {
        var usage = Usage();
        foreach (var (block, i) in blocks.Select((b, i) => (b, i)))
            usage.AddBlock($"res-{i}", block);
        usage.Admit(1, 1);
        usage.Complete(1, used, 0);
        usage.Close(DateTime.UtcNow.AddMinutes(-10));

        Assert.Equal(shares, usage.Settlement().Select(s => s.Quantity).ToArray());
        Assert.Equal(blocks.Length, usage.Blocks.Count);
        Assert.Equal(Enumerable.Range(1, blocks.Length), usage.Blocks.Select(b => b.Number));
    }

    [Fact]
    public void ABlockHoldsSomething_AndThereIsAMost()
    {
        var usage = Usage();
        Assert.False(usage.AddBlock("res", 0));
        for (var i = 0; i < RunLlmUsage.MaxBlocks; i++)
            Assert.True(usage.AddBlock($"res-{i}", 1));
        Assert.False(usage.AddBlock("one-more", 1));
    }

    [Fact]
    public void ANewBlock_LeavesTheOlderBlocksRenewalAlone()
    {
        // BILL F5: block 1 is renewed at T; block 2, reserved later, must not move the renewal past T, or block 1
        // lapses before the poller extends it.
        var usage = Usage();
        Assert.True(usage.AddBlock("res-1", 100));
        var first = usage.ReservationRenewedAtUtc;
        Assert.NotNull(first);
        Thread.Sleep(20);
        Assert.True(usage.AddBlock("res-2", 100));
        Assert.Equal(first, usage.ReservationRenewedAtUtc);

        Assert.True(usage.MarkReservationExtended());
        Assert.True(usage.ReservationRenewedAtUtc > first, "extending renews them all");
    }

    [Fact]
    public void ABlockRefusedAnExtension_DoesntStopTheOthersBeingExtended()
    {
        var usage = Usage();
        usage.AddBlock("res-1", 100);
        usage.AddBlock("res-2", 100);

        Assert.True(usage.MarkBlocksExtendRefused([1]));
        Assert.Equal([true, false], usage.Blocks.Select(b => b.ExtendRefused));
        Assert.Null(usage.ReservationExtendRefusedAtUtc);
        Assert.False(usage.MarkBlocksExtendRefused([1]), "refused once");
        Assert.False(usage.MarkBlocksExtendRefused([]));

        Assert.True(usage.MarkBlocksExtendRefused([2]));
        Assert.NotNull(usage.ReservationExtendRefusedAtUtc);
    }
}
