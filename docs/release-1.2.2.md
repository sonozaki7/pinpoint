# Pinpoint 1.2.2 — beta

A small display-label fix on top of [1.2.1](release-1.2.1.md). The phone page previously said **App 1.2.0** even when the actual installed/build metadata was 1.2.1. It now reads the glasses package's version directly. A regression checks that the phone label, package and install manifest always agree.

This changes the displayed label only. It does not change API protocols, provider permissions, pairing or Gmail/T3 send behaviour. T3 access stays configured on the Mac; Telegram is optional and is not required for Gmail.

The glasses checks now include **243 tests**, including the new version regression, plus type/build, interface and complete install-package verification. The unchanged server previously passed **617 tests**; its deployed source identity is unchanged. Physical G2/R1 testing is still unverified, so the release remains a beta.

The demo keeps the existing real T3 workflow and visuals. The judge-information addendum adds local T3 setup instructions and real safe before/after pairing captures, a clearer day-in-the-life context, and one sentence distinguishing control of existing T3 work from a new Even AI chat. Credential entry is omitted for privacy; no OAuth login screen is invented. The recorded core workflow used 1.2.0 and the separately recorded connection used deployed 1.2.1; neither was relabelled as 1.2.2 footage.

Package: `pinpoint.ehpk`, version **1.2.2**, SDK **0.0.16**, minimum Even app **2.2.10**. Node.js 22.15 or newer is required for release packaging.
